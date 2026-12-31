import React from 'react';
import { useDroppable } from '@dnd-kit/core';
import { UNGROUPED_SPOT_ID } from './sidebar-drop';

/**
 * Where the ungrouped rows would start, while the panel shows none: the place a
 * dragged project leaves its group. It takes no room of its own, so nothing
 * moves until the drag reaches it, and the slot row opens after it, outside the
 * element dnd-kit measures.
 */
export function UngroupedDropSpot({ children }: { children: React.ReactNode }) {
  const { setNodeRef } = useDroppable({ id: UNGROUPED_SPOT_ID });
  return (
    <>
      <div ref={setNodeRef} />
      {children}
    </>
  );
}
