import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { api } from '../api';
import { fillColor } from '../format';
import type { CellView, Layout } from '../types';

interface SceneRefs {
  boxesByCell: Map<number, THREE.Mesh[]>;
  zones: THREE.Object3D[];
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  layout: Layout;
}

/**
 * 3D-модель помещения со стеллажами на Three.js.
 *
 * Сцена строится один раз при загрузке планировки и далее не пересоздаётся:
 * подсветка заказа/поиска и выбор ячейки меняют только цвета коробок,
 * поэтому камера и позиция обзора не сбрасываются.
 */
export default function Warehouse3D() {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<SceneRefs | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [selected, setSelected] = useState<CellView | null>(null);
  const [hovered, setHovered] = useState<CellView | null>(null);
  const [searchParams] = useSearchParams();
  const [highlight, setHighlight] = useState<Set<number>>(new Set());
  const [highlightLabel, setHighlightLabel] = useState('');
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    api
      .layout()
      .then(setLayout)
      .catch(() => setLayout(null));
  }, []);

  // --- Построение сцены (один раз). ---
  useEffect(() => {
    if (!layout || !mountRef.current) return;
    const mount = mountRef.current;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0b1120');

    const camera = new THREE.PerspectiveCamera(50, mount.clientWidth / mount.clientHeight, 0.1, 200);
    camera.position.set(16, 13, 17);

    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(layout.room.width / 2, 1, layout.room.depth / 2);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2.05;
    controls.minDistance = 3;
    controls.maxDistance = 40;

    scene.add(new THREE.HemisphereLight('#dbeafe', '#1e293b', 1.2));
    const dirLight = new THREE.DirectionalLight('#ffffff', 1.8);
    dirLight.position.set(10, 18, 8);
    scene.add(dirLight);
    const fillLight = new THREE.DirectionalLight('#94a3b8', 0.6);
    fillLight.position.set(-8, 6, -6);
    scene.add(fillLight);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(layout.room.width, layout.room.depth),
      new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.9 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(layout.room.width / 2, 0, layout.room.depth / 2);
    scene.add(floor);

    const grid = new THREE.GridHelper(layout.room.width, Math.round(layout.room.width), '#334155', '#273449');
    grid.position.set(layout.room.width / 2, 0.01, layout.room.depth / 2);
    scene.add(grid);

    const wallMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.8,
      transparent: true,
      opacity: 0.3,
      side: THREE.DoubleSide,
    });
    const RW = layout.room.width;
    const RD = layout.room.depth;
    const makeWall = (w: number, x: number, z: number, ry: number) => {
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(w, 3), wallMat);
      wall.position.set(x, 1.5, z);
      wall.rotation.y = ry;
      scene.add(wall);
    };
    makeWall(RW, RW / 2, 0, 0);
    makeWall(RD, 0, RD / 2, Math.PI / 2);
    makeWall(RD, RW, RD / 2, Math.PI / 2);

    const cellIndex = new Map<string, CellView>();
    for (const cell of layout.cells) {
      cellIndex.set(`${cell.rackId}-${cell.level}-${cell.position}`, cell);
    }

    const postMat = new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.6, metalness: 0.3 });
    const shelfMat = new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.7 });

    const boxesByCell = new Map<number, THREE.Mesh[]>();
    const zones: THREE.Object3D[] = [];

    for (const rack of layout.racks) {
      const group = new THREE.Group();
      const rackH = rack.levels * rack.levelHeight;

      for (const [px, pz] of [
        [0, 0],
        [rack.width, 0],
        [0, rack.depth],
        [rack.width, rack.depth],
      ] as const) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.08, rackH, 0.08), postMat);
        post.position.set(px, rackH / 2, pz);
        group.add(post);
      }

      for (let level = 1; level <= rack.levels; level++) {
        const y = (level - 0.5) * rack.levelHeight;

        const shelf = new THREE.Mesh(new THREE.BoxGeometry(rack.width, 0.04, rack.depth), shelfMat);
        shelf.position.set(rack.width / 2, y, rack.depth / 2);
        group.add(shelf);

        const cellDepth = rack.depth / rack.cellsPerLevel;
        for (let pos = 1; pos <= rack.cellsPerLevel; pos++) {
          const cell = cellIndex.get(`${rack.id}-${level}-${pos}`);
          const zCenter = (pos - 0.5) * cellDepth;

          if (cell && cell.used > 0) {
            const boxes = Math.min(cell.used, 3);
            const meshes: THREE.Mesh[] = [];
            for (let b = 0; b < boxes; b++) {
              const size = 0.3;
              const box = new THREE.Mesh(
                new THREE.BoxGeometry(size, size, size),
                new THREE.MeshStandardMaterial({ color: fillColor(cell.fill, cell.status), roughness: 0.5 }),
              );
              box.position.set(
                rack.width / 2 + (b % 2 === 0 ? -0.2 : 0.2),
                y + 0.04 + size / 2,
                zCenter + (b === 2 ? 0.18 : 0),
              );
              group.add(box);
              meshes.push(box);
            }
            boxesByCell.set(cell.id, meshes);
          }

          if (cell) {
            const zone = new THREE.Mesh(
              new THREE.BoxGeometry(rack.width, rack.levelHeight, cellDepth),
              new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
            );
            zone.position.set(rack.width / 2, y, zCenter);
            zone.userData = { cell };
            group.add(zone);
            zones.push(zone);
          }
        }
      }

      group.position.set(rack.x, 0, rack.y);
      scene.add(group);
    }

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const pick = (event: MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(zones, false);
      return hits.length > 0 ? (hits[0].object.userData.cell as CellView) : null;
    };

    const onPointerMove = (event: MouseEvent) => {
      const cell = pick(event);
      setHovered(cell);
      renderer.domElement.style.cursor = cell ? 'pointer' : 'default';
    };
    const onClick = (event: MouseEvent) => {
      const cell = pick(event);
      if (cell) setSelected(cell);
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('click', onClick);

    let raf = 0;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const onResize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener('resize', onResize);

    sceneRef.current = { boxesByCell, zones, camera, controls, layout };

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('click', onClick);
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
      sceneRef.current = null;
    };
  }, [layout]);

  // --- Обновление цветов при изменении подсветки/выбора (без пересоздания сцены). ---
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs || !layout) return;
    for (const [cellId, meshes] of refs.boxesByCell) {
      const cell = layout.cells.find((c) => c.id === cellId);
      if (!cell) continue;
      const isHl = highlight.has(cellId);
      const isSel = selected?.id === cellId;
      for (const mesh of meshes) {
        const mat = mesh.material as THREE.MeshStandardMaterial;
        mat.color.set(isHl ? '#f97316' : isSel ? '#8b5cf6' : fillColor(cell.fill, cell.status));
        mat.emissive.set(isHl ? '#f97316' : '#000000');
        mat.emissiveIntensity = isHl ? 0.5 : 0;
      }
    }
  }, [highlight, selected, layout]);

  // --- Подсветка заказа по параметру ?order=ID. ---
  useEffect(() => {
    const orderId = searchParams.get('order');
    if (!orderId || !layout) return;
    api
      .order(Number(orderId))
      .then((order) => {
        const ids = new Set<number>();
        for (const it of order.items ?? []) if (it.locationId != null) ids.add(it.locationId);
        setHighlight(ids);
        setHighlightLabel(`Заказ ${order.number}`);
        const first = layout.cells.find((c) => ids.has(c.id));
        if (first) {
          setSelected(first);
          focusCell(first);
        }
      })
      .catch(() => setHighlight(new Set()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, layout]);

  const focusCell = (cell: CellView) => {
    const refs = sceneRef.current;
    if (!refs) return;
    const rack = refs.layout.racks.find((r) => r.id === cell.rackId);
    if (!rack) return;
    const cx = rack.x + rack.width / 2;
    const cz = rack.y + rack.depth / 2;
    refs.controls.target.set(cx, 1.2, cz);
    refs.camera.position.set(cx + 5, 5.5, cz + 5.5);
    refs.controls.update();
  };

  const resetView = () => {
    const refs = sceneRef.current;
    if (!refs) return;
    refs.controls.target.set(refs.layout.room.width / 2, 1, refs.layout.room.depth / 2);
    refs.camera.position.set(16, 13, 17);
    refs.controls.update();
  };

  const runSearch = async () => {
    if (!search.trim()) {
      setHighlight(new Set());
      setHighlightLabel('');
      return;
    }
    setSearching(true);
    try {
      const res = await api.search(search.trim());
      const ids = new Set<number>();
      for (const r of res) for (const loc of r.locations) ids.add(loc.id);
      setHighlight(ids);
      setHighlightLabel(`Поиск «${search.trim()}» — ${ids.size} ячеек`);
      const first = layout?.cells.find((c) => ids.has(c.id));
      if (first) {
        setSelected(first);
        focusCell(first);
      }
    } catch {
      setHighlight(new Set());
      setHighlightLabel('Ничего не найдено');
    } finally {
      setSearching(false);
    }
  };

  const info = selected ?? hovered;

  return (
    <div>
      <h1 className="page-title">Склад — 3D модель</h1>
      <p className="page-sub">
        Интерактивная модель помещения со стеллажами. Вращайте мышью (левая кнопка), приближайте колесом. Коробки на
        полках — размещённые товары, оранжевым подсвечены ячейки заказа или результата поиска.
      </p>

      <div className="toolbar">
        <input
          className="input"
          style={{ maxWidth: 280 }}
          placeholder="Поиск: штрихкод, SKU, номер заказа…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && runSearch()}
        />
        <button className="btn primary" onClick={runSearch} disabled={searching}>
          {searching ? 'Поиск…' : 'Найти'}
        </button>
        {highlight.size > 0 && (
          <button
            className="btn"
            onClick={() => {
              setHighlight(new Set());
              setHighlightLabel('');
              setSearch('');
            }}
          >
            Сбросить
          </button>
        )}
        <button className="btn" onClick={resetView} title="Вернуть обзор по умолчанию">
          Сбросить вид
        </button>
      </div>

      {highlightLabel && (
        <div className="card" style={{ marginBottom: 8, padding: '8px 14px', borderColor: 'var(--accent)' }}>
          <span className="muted">Подсветка:</span> <b>{highlightLabel}</b>
          <span className="muted"> · {highlight.size} ячеек</span>
        </div>
      )}

      <div className="warehouse-layout">
        <div className="view3d-wrap" ref={mountRef}>
          {!layout && <div className="empty">Загрузка модели…</div>}
          <div className="view3d-hint">ЛКМ — выбрать ячейку · ЛКМ с зажатой — вращение · колесо — масштаб</div>
        </div>

        <div className="side-panel">
          {info ? (
            <div>
              <h3 style={{ marginTop: 0 }}>
                Ячейка <span style={{ color: 'var(--accent)' }}>{info.code}</span>
              </h3>
              <p className="muted">
                Стеллаж {info.rackCode} · Полка {info.level} · Позиция {info.position}
              </p>
              <p>
                Заполнение:{' '}
                <b>
                  {info.used}/{info.capacity}
                </b>{' '}
                ({Math.round(info.fill * 100)}%)
              </p>
              <div style={{ height: 10, background: 'var(--panel-2)', borderRadius: 5, overflow: 'hidden', marginBottom: 14 }}>
                <div
                  style={{
                    height: '100%',
                    width: `${info.fill * 100}%`,
                    background: fillColor(info.fill, info.status),
                  }}
                />
              </div>

              <h4 style={{ marginBottom: 8 }}>Содержимое</h4>
              {info.contents.length > 0 ? (
                <table>
                  <thead>
                    <tr>
                      <th>Товар</th>
                      <th>Кол-во</th>
                    </tr>
                  </thead>
                  <tbody>
                    {info.contents.map((c, i) => (
                      <tr key={i}>
                        <td>
                          <div>{c.productName}</div>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {c.sku}
                            {c.orderNumber ? ` · ${c.orderNumber}` : ''}
                          </div>
                        </td>
                        <td>
                          <b>{c.qty}</b>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">Ячейка пуста.</p>
              )}
            </div>
          ) : (
            <div>
              <h3 style={{ marginTop: 0 }}>Ячейка не выбрана</h3>
              <p className="muted">
                Кликните по ячейке на 3D-модели, чтобы увидеть её содержимое. Оранжевым подсвечены ячейки заказа или
                результата поиска.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
