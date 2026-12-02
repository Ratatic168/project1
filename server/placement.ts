/**
 * Подключаемый движок размещения товаров по ячейкам.
 *
 * Стратегия — это функция, которая по товару и количеству подбирает ячейку.
 * Активная стратегия хранится в таблице settings (ключ placement_strategy),
 * поэтому её можно менять в рантайме через API без перезапуска.
 *
 * Доступные стратегии:
 *  - first_fit — первая ячейка, куда помещается товар по количеству (просто).
 *  - optimal   — учитывает габариты (объём), вес и категорию: подбирает место
 *                с наименьшим остатком свободного объёма, тяжёлое кладёт ниже.
 */
import { db } from './db.ts';
import type { Product } from './domain.ts';

export interface PlacementCandidate {
  id: number;
  code: string;
  rackId: number;
  level: number;
  position: number;
  capacity: number;
  usedUnits: number;
  /** Свободный объём ячейки, м³ (габаритный, по стеллажу). */
  freeVolume: number;
  /** Свободных мест по количеству единиц. */
  freeUnits: number;
  /** Категории товаров, уже лежащих в ячейке. */
  categories: string[];
}

export interface PlacementStrategy {
  name: string;
  label: string;
  description: string;
  pick: (product: Product, qty: number, candidates: PlacementCandidate[]) => PlacementCandidate | null;
}

/** Простой перебор: первая ячейка с достаточным свободным местом по количеству. */
const firstFit: PlacementStrategy = {
  name: 'first_fit',
  label: 'Простой (first fit)',
  description: 'Кладёт товар в первую ячейку с достаточным количеством свободных мест.',
  pick: (_product, qty, candidates) => candidates.find((c) => c.freeUnits >= qty) ?? null,
};

/**
 * Оптимальная стратегия: учитывает объём товара и ячейки, вес (тяжёлое ниже)
 * и совместимость по категории (похожее рядом). Минимизирует «размазывание»
 * товара по складу и не кладёт в одну ячейку несовместимые вещи.
 */
const optimal: PlacementStrategy = {
  name: 'optimal',
  label: 'Оптимальный (по габаритам)',
  description:
    'Подбирает ячейку с учётом объёма, веса и категории: тяжёлое ниже, похожие категории вместе, минимум остатка объёма.',
  pick: (product, qty, candidates) => {
    const neededVolume = product.width * product.height * product.depth * qty;

    const fitted = candidates.filter((c) => c.freeUnits >= qty && c.freeVolume >= neededVolume);
    if (fitted.length === 0) return null;

    let best: PlacementCandidate | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const c of fitted) {
      // 1. Остаток объёма после размещения (меньше — лучше, плотнее упаковка).
      const leftover = c.freeVolume - neededVolume;
      const leftoverScore = leftover; // в м³, небольшое число

      // 2. Штраф за высокую полку, усиленный для тяжёлых товаров:
      //    тяжёлое не должно лезть наверх.
      const weightPenalty = product.weight * c.level * 0.02;

      // 3. Бонус за совместимость: категория уже присутствует в ячейке.
      const sameCategory = c.categories.some((cat) => cat === product.category);
      const categoryBonus = sameCategory ? -0.05 : 0.05;

      const score = leftoverScore + weightPenalty + categoryBonus;
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  },
};

const STRATEGIES: Record<string, PlacementStrategy> = { first_fit: firstFit, optimal };

export function listStrategies(): Array<Pick<PlacementStrategy, 'name' | 'label' | 'description'>> {
  return Object.values(STRATEGIES).map(({ name, label, description }) => ({ name, label, description }));
}

export function getActiveStrategyName(): string {
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'placement_strategy'`).get() as
    | { value: string }
    | undefined;
  const name = row?.value ?? 'optimal';
  return STRATEGIES[name] ? name : 'optimal';
}

export function setActiveStrategy(name: string): string {
  if (!STRATEGIES[name]) throw new Error(`Неизвестная стратегия размещения: ${name}`);
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('placement_strategy', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(name);
  return name;
}

export function getStrategy(name?: string): PlacementStrategy {
  return STRATEGIES[name ?? getActiveStrategyName()] ?? optimal;
}

/**
 * Собирает кандидатов — все ячейки с расчётом свободного места и объёма.
 * Объём ячейки вычисляется по габаритам стеллажа и высоте уровня.
 */
export function collectCandidates(): PlacementCandidate[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.code, l.rack_id, l.level, l.position, l.capacity,
              r.width AS rack_w, r.depth AS rack_d, r.cells_per_level AS cpl, r.level_height AS lh,
              COALESCE((SELECT SUM(s.qty) FROM stock s WHERE s.location_id = l.id), 0) AS used_units
       FROM locations l
       JOIN racks r ON r.id = l.rack_id
       WHERE l.status != 'blocked'
       ORDER BY r.code, l.level, l.position`,
    )
    .all() as Array<Record<string, unknown>>;

  const catRows = db
    .prepare(
      `SELECT s.location_id, p.category
       FROM stock s JOIN products p ON p.id = s.product_id`,
    )
    .all() as Array<{ location_id: number; category: string }>;

  const cats = new Map<number, Set<string>>();
  for (const cr of catRows) {
    if (!cats.has(cr.location_id)) cats.set(cr.location_id, new Set());
    cats.get(cr.location_id)!.add(cr.category);
  }

  return rows.map((r) => {
    const cellDepth = Number(r.rack_d) / Number(r.cpl);
    const cellVolume = Number(r.rack_w) * cellDepth * Number(r.lh);
    const usedUnits = Number(r.used_units);
    return {
      id: Number(r.id),
      code: String(r.code),
      rackId: Number(r.rack_id),
      level: Number(r.level),
      position: Number(r.position),
      capacity: Number(r.capacity),
      usedUnits,
      freeUnits: Number(r.capacity) - usedUnits,
      freeVolume: cellVolume,
      categories: [...(cats.get(Number(r.id)) ?? [])],
    };
  });
}

/** Подобрать ячейку для товара текущей активной стратегией. */
export function pickCell(product: Product, qty: number): PlacementCandidate | null {
  const strategy = getStrategy();
  return strategy.pick(product, qty, collectCandidates());
}
