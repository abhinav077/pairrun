'use client';

// Client components can't read PLANT (it's a server environment variable), so
// the root layout hands them the list through this context.

import { createContext, use, type ReactNode } from 'react';

import type { Regression } from '@/lib/planted';

const PlantedContext = createContext<readonly Regression[]>([]);

export function PlantedProvider(props: { planted: readonly Regression[]; children: ReactNode }) {
  return <PlantedContext value={props.planted}>{props.children}</PlantedContext>;
}

/** In client components: is this regression switched on? */
export function usePlanted(name: Regression): boolean {
  return use(PlantedContext).includes(name);
}
