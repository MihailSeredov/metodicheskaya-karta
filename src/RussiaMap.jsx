import { useEffect, useId, useRef, useState } from "react";
import boundaries from "./assets/russia-boundaries.js";
import outline from "./assets/russia-outline.js";

const WIDTH = 960;
const HEIGHT = 410;
const MAX_SCALE = 6;
const HOME = { x: 0, y: 0, scale: 1 };
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function translatePoint(point, transform) {
  return {
    x: (point.x - transform.x) / transform.scale,
    y: (point.y - transform.y) / transform.scale,
  };
}

function zoom(transform, factor, from, to = from) {
  const scale = clamp(transform.scale * factor, 1, MAX_SCALE);
  const anchor = translatePoint(from, transform);
  return { scale, x: to.x - anchor.x * scale, y: to.y - anchor.y * scale };
}

export default function RussiaMap({ cities, selectedCity, pendingCityPoint, focusPoint, writesDisabled, onSelect, onAddPoint }) {
  const mapId = useId();
  const svg = useRef(null);
  const mapLayer = useRef(null);
  const camera = useRef(HOME);
  const pointers = useRef(new Map());
  const dragged = useRef(false);
  const [view, setView] = useState(HOME);
  const [isMoving, setIsMoving] = useState(false);

  function updateView({ x, y, scale }) {
    // At zoom, even a point on the edge of the SVG can occupy the center.
    const next = scale === 1 ? HOME : {
      x: clamp(x, WIDTH / 2 - WIDTH * scale, WIDTH / 2),
      y: clamp(y, HEIGHT / 2 - HEIGHT * scale, HEIGHT / 2),
      scale,
    };
    camera.current = next;
    setView(next);
  }

  useEffect(() => {
    if (!focusPoint) return;
    const scale = 2.5;
    const frame = requestAnimationFrame(() => {
      updateView({ scale, x: WIDTH / 2 - focusPoint.x * scale, y: HEIGHT / 2 - focusPoint.y * scale });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusPoint]);

  function svgPoint(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.current.getScreenCTM().inverse());
  }

  useEffect(() => {
    const surface = svg.current;
    function handleWheel(event) {
      if (pointers.current.size || (!event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      const anchor = new DOMPoint(event.clientX, event.clientY).matrixTransform(surface.getScreenCTM().inverse());
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 180 : 1;
      updateView(zoom(camera.current, Math.exp(-event.deltaY * unit * 0.0025), anchor));
    }
    surface.addEventListener("wheel", handleWheel, { passive: false });
    return () => surface.removeEventListener("wheel", handleWheel);
  }, []);

  function pointerDown(event) {
    const active = pointers.current;
    if (event.button !== 0 || active.size >= 2) return;
    if (!active.size) dragged.current = false;
    const client = { x: event.clientX, y: event.clientY };
    active.set(event.pointerId, { start: client, point: svgPoint(event) });
    if (active.size === 2) beginGesture(event.currentTarget);
  }

  function beginGesture(surface) {
    if (dragged.current) {
      // The second pointer still needs capture when a drag becomes a pinch.
      for (const id of pointers.current.keys()) surface.setPointerCapture(id);
      return;
    }

    dragged.current = true;
    const frame = surface.getScreenCTM().inverse().multiply(mapLayer.current.getScreenCTM());
    updateView({ x: frame.e, y: frame.f, scale: clamp(frame.a, 1, MAX_SCALE) });
    setIsMoving(true);
    for (const id of pointers.current.keys()) surface.setPointerCapture(id);
  }

  function pointerMove(event) {
    const active = pointers.current;
    const pointer = active.get(event.pointerId);
    if (!pointer) return;
    const point = svgPoint(event);

    if (active.size === 2) {
      const [other] = [...active].filter(([id]) => id !== event.pointerId).map(([, item]) => item.point);
      const previousDistance = distance(pointer.point, other);
      const factor = previousDistance > 0 ? distance(point, other) / previousDistance : 1;
      updateView(zoom(camera.current, factor, midpoint(pointer.point, other), midpoint(point, other)));
    } else {
      if (!dragged.current && distance(pointer.start, { x: event.clientX, y: event.clientY }) < 5) return;
      if (!dragged.current) beginGesture(event.currentTarget);
      const { x, y, scale } = camera.current;
      updateView({ x: x + point.x - pointer.point.x, y: y + point.y - pointer.point.y, scale });
    }
    pointer.point = point;
  }

  function pointerEnd(event) {
    if (pointers.current.delete(event.pointerId) && pointers.current.size === 0) setIsMoving(false);
  }

  function pointerLeave(event) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) pointerEnd(event);
  }

  function addPoint(event) {
    if (writesDisabled || dragged.current) return;
    const matrix = mapLayer.current.getScreenCTM().inverse();
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
    onAddPoint({
      x: Math.round(clamp(point.x, 0, WIDTH)),
      y: Math.round(clamp(point.y, 0, HEIGHT)),
    });
  }

  function changeZoom(factor) {
    updateView(zoom(camera.current, factor, { x: WIDTH / 2, y: HEIGHT / 2 }));
  }

  return (
    <div className="map-wrap">
      <svg
        ref={svg}
        className={isMoving ? "russia-map is-moving" : "russia-map"}
        viewBox="0 0 960 410"
        role="group"
        aria-label="Карта России с метками городов"
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
        onPointerLeave={pointerLeave}
        onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) pointerEnd(event);
        }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <defs>
          <pattern id={mapId + "-dots"} width="18" height="18" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" fill="#ba925a" opacity=".48" />
          </pattern>
          <linearGradient id={mapId + "-land"} x1="0%" y1="100%" x2="95%" y2="0%">
            <stop offset="0%" stopColor="#f4d28c" />
            <stop offset="54%" stopColor="#e9b65b" />
            <stop offset="100%" stopColor="#d69032" />
          </linearGradient>
          <clipPath id={mapId + "-outline"}>
            <path d={outline} clipRule="evenodd" />
          </clipPath>
        </defs>
        <rect width={WIDTH} height={HEIGHT} fill={`url(#${mapId}-dots)`} />
        <g
          ref={mapLayer}
          className="map-layer"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        >
          <path
            className={writesDisabled ? "land" : "land can-place-city"}
            d={outline}
            fill={`url(#${mapId}-land)`}
            fillRule="evenodd"
            vectorEffect="non-scaling-stroke"
            onClick={addPoint}
          />
          <path
            aria-hidden="true"
            className="region-boundaries"
            d={boundaries}
            clipPath={`url(#${mapId}-outline)`}
            vectorEffect="non-scaling-stroke"
          />
          {cities.map((city) => {
            const active = selectedCity === city.id;
            return (
              <g
                key={city.id}
                className={active ? "map-marker active" : "map-marker"}
                transform={`translate(${city.x} ${city.y}) scale(${1 / view.scale})`}
                onClick={(event) => {
                  if (!dragged.current || event.detail === 0) onSelect(city.id);
                }}
                role="button"
                tabIndex={0}
                aria-label={["Материалы города " + city.name, city.region].filter(Boolean).join(", ")}
                aria-pressed={active}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSelect(city.id);
                  }
                }}
              >
                <circle r="20" className="marker-hit" />
                {active && <circle r="17" className="marker-halo" />}
                <circle r={active ? 8 : 6} className="marker-dot" />
                <text y={active ? "-21" : "-14"} textAnchor="middle" className="marker-label">{city.name}</text>
              </g>
            );
          })}
          {pendingCityPoint && (
            <g
              aria-hidden="true"
              className="map-preview-point"
              transform={`translate(${pendingCityPoint.x} ${pendingCityPoint.y}) scale(${1 / view.scale})`}
            >
              <circle r="14" className="marker-halo" />
              <circle r="6" className="marker-dot" />
            </g>
          )}
        </g>
      </svg>
      <div className="map-toolbar" role="group" aria-label="Масштаб карты">
        <button className="map-control" type="button" disabled={view.scale >= MAX_SCALE}
          onClick={() => changeZoom(1.5)} aria-label="Приблизить карту" title="Приблизить">+</button>
        <button className="map-control" type="button" disabled={view.scale <= 1}
          onClick={() => changeZoom(1 / 1.5)} aria-label="Отдалить карту" title="Отдалить">−</button>
        <button className="map-control map-reset" type="button" disabled={view.scale <= 1}
          onClick={() => updateView(HOME)}>Сбросить</button>
        <output className="map-zoom-value" aria-label="Текущий масштаб">{Math.round(view.scale * 100)}%</output>
      </div>
    </div>
  );
}
