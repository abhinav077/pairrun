'use client';

import { useEffect, useRef } from 'react';

interface ZoomTiles {
  tiles: { level: number; x: number; y: number; key: string }[];
  maxZoom: number;
}

/**
 * The tile index a zoom viewer would use: every tile of every zoom level, about
 * 1 MB of small objects. It stands in for the per-page state a real gallery keeps.
 */
function buildZoomTiles(): ZoomTiles {
  const tiles: ZoomTiles['tiles'] = [];
  for (let level = 0; level < 7; level++) {
    const across = 2 ** level;
    for (let x = 0; x < across; x++) {
      for (let y = 0; y < across; y++) tiles.push({ level, x, y, key: `${level}/${x}/${y}` });
    }
  }
  return { tiles, maxZoom: 2 };
}

/** The product's main image. Hovering zooms in, more on wide windows. */
export function ProductGallery(props: { src: string; alt: string; width: number; height: number }) {
  const figureRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const figure = figureRef.current;
    if (figure === null) return;
    const zoom = buildZoomTiles();
    const onResize = () => {
      figure.style.setProperty('--zoom', String(window.innerWidth >= 1024 ? zoom.maxZoom : 1.5));
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return (
    <figure ref={figureRef} className="gallery">
      <img
        src={props.src}
        alt={props.alt}
        width={props.width}
        height={props.height}
        fetchPriority="high"
      />
    </figure>
  );
}
