export type VectorClock = Record<string, number>;

export interface CRDTChar {
  id: string;
  peerId: string;
  logicalClock: number;
  char: string;
  state: 'active' | 'deleted';
  timestamp: number;
  originId?: string | null;
}

export type CRDTDocument = CRDTChar[];