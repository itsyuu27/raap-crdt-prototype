import { CRDTChar, CRDTDocument } from './types';

export const createCRDTChar = (
  char: string, 
  peerId: string, 
  logicalClock: number,
  originId: string | null = null 
): CRDTChar => ({
  id: `${peerId}-${logicalClock}-${Math.random().toString(36).substring(2, 7)}`,
  peerId,
  logicalClock,
  char,
  state: 'active',
  timestamp: Date.now(),
  originId 
});

export const evaluateVisibleText = (doc: CRDTDocument): string => {
  return doc.filter(c => c.state === 'active').map(c => c.char).join('');
};

export const mergeCRDTDoc = (localDoc: CRDTDocument, incomingDelta: CRDTDocument): CRDTDocument => {
  const mergedMap = new Map<string, CRDTChar>();

  // 1. Load local document into map
  localDoc.forEach(item => mergedMap.set(item.id, item));

  // 2. Merge incoming operations (Tombstones win)
  incomingDelta.forEach(incoming => {
    const existing = mergedMap.get(incoming.id);
    if (!existing) {
      mergedMap.set(incoming.id, incoming);
    } else if (incoming.state === 'deleted' && existing.state === 'active') {
      mergedMap.set(incoming.id, { ...existing, state: 'deleted' });
    }
  });

  const allNodes = Array.from(mergedMap.values());

  // 3. Build parent-child relationships (Phase 2 Fix: Safe Fallback)
  const childrenMap = new Map<string | null, CRDTChar[]>();
  allNodes.forEach(node => {
    let parentId: string | null = node.originId || null;
    
    // If the parent was deleted by RAAP, it won't exist in mergedMap.
    // Attach it to the root (null) so the character isn't orphaned and permanently invisible.
    if (parentId !== null && !mergedMap.has(parentId)) {
      parentId = null; 
    }

    if (!childrenMap.has(parentId)) {
      childrenMap.set(parentId, []);
    }
    childrenMap.get(parentId)!.push(node);
  });

  // 4. Sort siblings deterministically
  for (const siblings of childrenMap.values()) {
    siblings.sort((a, b) => {
      if (a.peerId === b.peerId) return a.logicalClock - b.logicalClock;
      return a.peerId.localeCompare(b.peerId); 
    });
  }

  // 5. Iterative Pre-order Depth-First Search (Phase 1 Fix: Stack Overflow Prevention)
  const resultArray: CRDTChar[] = [];
  const rootChildren = childrenMap.get(null) || [];
  
  // Create a manual stack to replace the recursive function
  const stack = [...rootChildren].reverse(); 

  while (stack.length > 0) {
    const current = stack.pop()!;
    resultArray.push(current);
    
    const children = childrenMap.get(current.id) || [];
    // Push children in reverse order to maintain chronological DFS traversal
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }

  return resultArray;
};