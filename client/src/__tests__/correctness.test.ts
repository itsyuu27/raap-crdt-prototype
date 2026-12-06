import { createCRDTChar, evaluateVisibleText, mergeCRDTDoc } from '../crdtEngine';
import { executeRAAPPruning, getLiveMemoryTelemetry } from '../raapEngine';
import { CRDTDocument, VectorClock } from '../types';
import { describe, it, expect } from '@jest/globals';

describe('CRDT and RAAP Correctness Evaluation (Phase 2)', () => {

  describe('Scenario 1: Concurrent Insertions', () => {
    it('resolves LWW tie-breakers deterministically by sorting peer IDs alphabetically', () => {
      // Arrange: Two peers insert a character at the exact same logical clock and position
      const charA = createCRDTChar('A', 'peer-1', 1, null);
      const charB = createCRDTChar('B', 'peer-2', 1, null);
      
      const localDoc: CRDTDocument = [charB];
      const incomingDelta: CRDTDocument = [charA];

      // Act: Merge the simultaneous edits
      const mergedDoc = mergeCRDTDoc(localDoc, incomingDelta);

      // Assert: The engine must sort deterministically. 'peer-1' precedes 'peer-2'.
      expect(mergedDoc[0].peerId).toBe('peer-1');
      expect(mergedDoc[1].peerId).toBe('peer-2');
      expect(evaluateVisibleText(mergedDoc)).toBe('AB');
    });
  });

  describe('Scenario 2: The RAAP Safety Invariant', () => {
    it('proves visible(prune(Mi)) = visible(Mi) by ensuring pruning never alters active text', () => {
      // Arrange: Construct a document with a mix of active characters and hidden tombstones
      const c1 = createCRDTChar('H', 'peer-1', 1, null);
      const c2 = createCRDTChar('e', 'peer-1', 2, c1.id);
      const c3 = { ...createCRDTChar('X', 'peer-1', 3, c2.id), state: 'deleted' as const }; // Tombstone
      const c4 = createCRDTChar('y', 'peer-1', 4, c3.id);
      
      const doc: CRDTDocument = [c1, c2, c3, c4];
      const visibleBefore = evaluateVisibleText(doc);

      // Setup a vector clock where all peers have acknowledged clock 4
      const vectorClock: VectorClock = { 'peer-1': 4, 'peer-2': 4 };
      const activePeers = ['peer-1', 'peer-2'];

      // Act: Execute the pruning algorithm
      const result = executeRAAPPruning(doc, vectorClock, activePeers);

      // Assert: Tombstone 'X' is purged, but the visible text 'Hey' remains perfectly intact
      expect(result.success).toBe(true);
      expect(result.prunedCount).toBe(1);
      expect(result.prunedDoc.length).toBe(3);
      expect(evaluateVisibleText(result.prunedDoc)).toBe(visibleBefore);
    });
  });

  describe('Scenario 3: Causal Stability', () => {
    it('safely retains unacknowledged tombstones during delayed out-of-order ghost edits', () => {
      // Arrange: A tombstone created at logical clock 5
      const tombstone = { ...createCRDTChar('Z', 'peer-1', 5, null), state: 'deleted' as const };
      const doc: CRDTDocument = [tombstone];

      // peer-2 has only acknowledged up to clock 3 (lagging/delayed network)
      const vectorClock: VectorClock = { 'peer-1': 5, 'peer-2': 3 };
      const activePeers = ['peer-1', 'peer-2'];

      // Act: Attempt to prune the state
      const result = executeRAAPPruning(doc, vectorClock, activePeers);

      // Assert: The engine must block the deletion because minSafeClock is 3, but the tombstone is at 5
      expect(result.success).toBe(true); 
      expect(result.prunedCount).toBe(0); // Nothing purged
      expect(result.prunedDoc.length).toBe(1); // Tombstone safely retained
      expect(result.prunedDoc[0].id).toBe(tombstone.id);
    });
  });

  describe('Scenario 4: Idempotent Operations & Empty States (CRDT Edge Cases)', () => {
    it('safely merges an empty incoming delta into an existing document', () => {
      // Arrange: A local document with one character, and an empty incoming update
      const localDoc: CRDTDocument = [createCRDTChar('A', 'peer-1', 1, null)];
      const incomingDelta: CRDTDocument = [];

      // Act: Merge them
      const mergedDoc = mergeCRDTDoc(localDoc, incomingDelta);

      // Assert: The local document remains unchanged
      expect(mergedDoc.length).toBe(1);
      expect(evaluateVisibleText(mergedDoc)).toBe('A');
    });

    it('ignores duplicate character insertions', () => {
      // Arrange: The exact same character arrives twice (network echo/retry)
      const charA = createCRDTChar('A', 'peer-1', 1, null);
      const localDoc: CRDTDocument = [charA];
      const incomingDelta: CRDTDocument = [charA];

      // Act: Merge the duplicate
      const mergedDoc = mergeCRDTDoc(localDoc, incomingDelta);

      // Assert: The engine deduplicates based on the unique ID, avoiding double-insertions
      expect(mergedDoc.length).toBe(1);
    });
  });

  describe('Scenario 5: RAAP Network Disruptions (Pruning Edge Cases)', () => {
    it('aborts pruning if the active peer list is empty or vector clock data is missing', () => {
      // Arrange: A document with a tombstone, but corrupted/missing network state
      const tombstone = { ...createCRDTChar('X', 'peer-1', 2, null), state: 'deleted' as const };
      const doc: CRDTDocument = [tombstone];
      
      // Act 1: Empty active peers list
      const resultEmptyPeers = executeRAAPPruning(doc, { 'peer-1': 2 }, []);
      
      // Act 2: A peer is active, but missing from the vector clock completely
      const resultMissingClock = executeRAAPPruning(doc, { 'peer-1': 2 }, ['peer-1', 'peer-2']);

      // Assert: The engine fails safely and refuses to delete anything to prevent data loss
      expect(resultEmptyPeers.prunedCount).toBe(0);
      expect(resultMissingClock.prunedCount).toBe(0);
    });

    it('handles a local document containing only tombstones without crashing', () => {
      // Arrange: A document where everything was deleted and fully acknowledged
      const t1 = { ...createCRDTChar('A', 'peer-1', 1, null), state: 'deleted' as const };
      const t2 = { ...createCRDTChar('B', 'peer-1', 2, t1.id), state: 'deleted' as const };
      const doc: CRDTDocument = [t1, t2];
      
      const vectorClock: VectorClock = { 'peer-1': 3, 'peer-2': 3 };

      // Act: Prune the empty document
      const result = executeRAAPPruning(doc, vectorClock, ['peer-1', 'peer-2']);

      // Assert: All tombstones are safely purged, leaving a perfectly clean 0-byte state
      expect(result.success).toBe(true);
      expect(result.prunedDoc.length).toBe(0);
      expect(evaluateVisibleText(result.prunedDoc)).toBe('');
    });
  });

  describe('Scenario 6: CRDT and RAAP Intersection (Orphans & Overrides)', () => {
    it('prioritizes incoming tombstones over active local characters', () => {
      // Covers crdtEngine.ts lines 33-34
      const activeChar = createCRDTChar('A', 'peer-1', 1, null);
      const localDoc: CRDTDocument = [activeChar];
      
      const incomingTombstone = { ...activeChar, state: 'deleted' as const };
      const merged = mergeCRDTDoc(localDoc, [incomingTombstone]);

      expect(merged[0].state).toBe('deleted');
    });

    it('safely reattaches orphaned child nodes to the root if RAAP purged their parent', () => {
      // Covers crdtEngine.ts line 48 (The most critical edge case)
      const localDoc: CRDTDocument = []; // Simulating a doc where the parent was already purged
      const delayedChild = createCRDTChar('B', 'peer-2', 2, 'purged-parent-id');
      
      const merged = mergeCRDTDoc(localDoc, [delayedChild]);

      // The child shouldn't be permanently invisible; it should attach to root
      expect(merged[0].id).toBe(delayedChild.id);
      expect(evaluateVisibleText(merged)).toBe('B');
    });

    it('sorts same-peer tie-breakers chronologically by logical clock', () => {
      // Covers crdtEngine.ts line 62
      const c1 = createCRDTChar('Y', 'peer-1', 2, null);
      const c2 = createCRDTChar('X', 'peer-1', 1, null);
      
      // Merge out of order
      const merged = mergeCRDTDoc([], [c1, c2]);

      // X (clock 1) must come before Y (clock 2)
      expect(evaluateVisibleText(merged)).toBe('XY'); 
    });
  });

  describe('Scenario 7: RAAP Memory Telemetry', () => {
    it('calculates memory telemetry against the defined container budget', () => {
      // Covers raapEngine.ts lines 27-39
      const telemetry = getLiveMemoryTelemetry();
      
      expect(telemetry.limitMB).toBe(128); // Must match DEFAULT_RAAP_CONFIG
      expect(telemetry).toHaveProperty('usedMB');
      expect(telemetry).toHaveProperty('usagePercent');
      expect(telemetry.usagePercent).toBeGreaterThanOrEqual(0);
      expect(telemetry.usagePercent).toBeLessThanOrEqual(100);
    });
    it('correctly traverses and merges parent-child relationships', () => {
      // Covers crdtEngine.ts line 79 (Depth-First Search children pushing)
      const parent = createCRDTChar('H', 'peer-1', 1, null);
      const child = createCRDTChar('i', 'peer-1', 2, parent.id); // 'i' is a child of 'H'
      
      const merged = mergeCRDTDoc([], [parent, child]);

      expect(evaluateVisibleText(merged)).toBe('Hi'); 
    });
  });

});