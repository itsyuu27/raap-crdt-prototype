//----------------Imports and External Dependencies-------------------
import { useState, useEffect, useRef, useMemo } from 'react';
import { io } from 'socket.io-client';
import localforage from 'localforage';
import { CRDTDocument, VectorClock } from './types';
import { createCRDTChar, evaluateVisibleText, mergeCRDTDoc } from './crdtEngine';
import { executeRAAPPruning, DEFAULT_RAAP_CONFIG, getLiveMemoryTelemetry } from './raapEngine';

//----------------Node Identity & Persistence Configuration-------------------
const urlParams = new URLSearchParams(window.location.search);
export const LOCAL_PEER_ID = urlParams.get('peer') || `peer-${Math.random().toString(36).slice(2, 7)}`;

const DOC_KEY = `raap_doc_${LOCAL_PEER_ID}`;
const VC_KEY = `raap_vc_${LOCAL_PEER_ID}`;

const socket = io('http://localhost:3001');

//----------------Benchmark Telemetry Schema-------------------
interface TelemetryPoint {
  opSequence: number;
  jsHeapMB: number;
  memoryLimitMB: number;
  usagePercent: number;
  totalObjects: number;
  tombstones: number;
  visibleChars: number;
  raapEnabled: boolean;
  chunkLatencyMs: number;
}

export default function App() {
  //----------------CRDT Document & Cluster State-------------------
  const [documentState, setDocumentState] = useState<CRDTDocument>([]);
  const [vectorClock, setVectorClock] = useState<VectorClock>({ [LOCAL_PEER_ID]: 0 });
  const [activePeers, setActivePeers] = useState<string[]>([]);
  const [isLoaded, setIsLoaded] = useState<boolean>(false);

  //----------------RAAP Engine & Telemetry State-------------------
  const [opCounter, setOpCounter] = useState<number>(0);
  const [ramStats, setRamStats] = useState({ usedMB: 0, limitMB: 0, usagePercent: 0 });
  const [raapEnabled, setRaapEnabled] = useState<boolean>(true);
  const [totalPrunedCount, setTotalPrunedCount] = useState<number>(0);
  const [lastPruneLog, setLastPruneLog] = useState<string>("Autonomous RAAP engine initialized.");

  //----------------Benchmark Tracking & Mutable Refs-------------------
  const telemetryHistory = useRef<TelemetryPoint[]>([]);
  const totalOpsFired = useRef<number>(0);
  const docStateRef = useRef<CRDTDocument>([]);
  const vcRef = useRef<VectorClock>({ [LOCAL_PEER_ID]: 0 });
  const [logCount, setLogCount] = useState<number>(0);
  const localClockRef = useRef<number>(0);

  // Guard flag to isolate active stress benchmarks from background React/IndexedDB hooks
  const isBenchmarking = useRef<boolean>(false);

  // Automated multi-cycle stress test configuration & progress tracking
  const [batchCycles, setBatchCycles] = useState<number>(30);
  const [interCycleDelayMs, setInterCycleDelayMs] = useState<number>(500);
  const [currentCycleProgress, setCurrentCycleProgress] = useState<number>(0);
  const abortBenchmarkRef = useRef<boolean>(false);

  // Keep mutable refs synchronized with latest React state for WebSocket callbacks
  useEffect(() => {
    docStateRef.current = documentState;
  }, [documentState]);

  useEffect(() => {
    const highestKnown = Math.max(0, ...Object.values(vectorClock));
    localClockRef.current = highestKnown;
    vcRef.current = vectorClock;
  }, [vectorClock]);

  //----------------Memoized Derived Document Telemetry-------------------
  /**
   * Computes visible text, tombstone count, and bloat ratio in a single memoized pass
   * so unrelated telemetry/heartbeat re-renders do not re-scan the CRDT array.
   */
  const { visibleText, tombstoneCount, bloatRatio } = useMemo(() => {
    let deleted = 0;
    for (let i = 0; i < documentState.length; i++) {
      if (documentState[i].state === 'deleted') deleted++;
    }
    const text = evaluateVisibleText(documentState);
    const ratio = documentState.length > 0
      ? ((deleted / documentState.length) * 100).toFixed(1)
      : "0.0";

    return { visibleText: text, tombstoneCount: deleted, bloatRatio: ratio };
  }, [documentState]);

  //----------------Autonomous RAAP Pruning Monitor (Interactive Mode)-------------------
  /**
   * Monitors real-time memory utilization during normal user editing and triggers
   * causally stable tombstone pruning once the 40% RAM threshold is reached.
   * Yields control when an automated benchmark loop is actively running.
   */
  useEffect(() => {
    if (!raapEnabled || !isLoaded || isBenchmarking.current) return;

    const currentTelemetry = getLiveMemoryTelemetry();
    const isOverOpsThreshold = opCounter >= DEFAULT_RAAP_CONFIG.opCounterThreshold;

    if (currentTelemetry.usagePercent >= DEFAULT_RAAP_CONFIG.memoryThresholdPercent) {
      const { prunedDoc, prunedCount, success, prunedIds } = executeRAAPPruning(
        docStateRef.current,
        vectorClock,
        activePeers
      );

      if (success && prunedCount > 0) {
        setDocumentState(prunedDoc);
        setTotalPrunedCount((prev) => prev + prunedCount);

        const trigger = isOverOpsThreshold ? "Ops Threshold" : "Heartbeat Sync";
        setLastPruneLog(`[Auto-RAAP] ${trigger} Sweep! RAM at ${currentTelemetry.usagePercent}%. Purged ${prunedCount}.`);

        socket.emit('prune-tombstones', prunedIds);
        setOpCounter(0);
      } else if (isOverOpsThreshold) {
        setOpCounter(0);
      }
    }
  }, [opCounter, vectorClock, activePeers, raapEnabled, isLoaded]);

  //----------------Local-First IndexedDB Persistence-------------------
  // Restore saved CRDT document and vector clock from IndexedDB on initial load
  useEffect(() => {
    const initStorage = async () => {
      const savedDoc = await localforage.getItem<CRDTDocument>(DOC_KEY);
      const savedVC = await localforage.getItem<VectorClock>(VC_KEY);

      if (savedDoc) setDocumentState(savedDoc);
      if (savedVC) setVectorClock(savedVC);
      else await localforage.setItem(VC_KEY, { [LOCAL_PEER_ID]: 0 });

      setIsLoaded(true);
    };
    initStorage();
  }, []);

  // Debounced IndexedDB persistence (1s idle delay prevents main-thread structured-clone stalls per keystroke)
  useEffect(() => {
    if (!isLoaded || isBenchmarking.current) return;

    const persistTimer = setTimeout(() => {
      localforage.setItem(DOC_KEY, documentState);
      localforage.setItem(VC_KEY, vectorClock);
    }, 1000);

    return () => clearTimeout(persistTimer);
  }, [documentState, vectorClock, isLoaded]);

  //----------------Vector Clock & Peer Synchronization Handlers-------------------
  const updateVectorClockFromDoc = (incomingDoc: CRDTDocument) => {
    setVectorClock((prevVC) => {
      const updatedVC = { ...prevVC };
      let changed = false;
      incomingDoc.forEach((charObj) => {
        if (charObj.peerId && charObj.logicalClock) {
          const currentMax = updatedVC[charObj.peerId] || 0;
          if (charObj.logicalClock > currentMax) {
            updatedVC[charObj.peerId] = charObj.logicalClock;
            changed = true;
          }
        }
      });
      return changed ? updatedVC : prevVC;
    });
  };

  // Register WebSocket event listeners for peer discovery, delta sync, and pruning broadcasts
  useEffect(() => {
    if (!isLoaded) return;

    setRamStats(getLiveMemoryTelemetry());

    const performHandshake = () => {
      socket.emit('peer-join', LOCAL_PEER_ID);
      socket.emit('request-sync');
    };

    socket.on('connect', performHandshake);
    performHandshake();

    socket.on('active-peers-update', (peers: string[]) => setActivePeers(peers));

    socket.on('receive-operation', (incomingDelta: CRDTDocument) => {
      setDocumentState((prevDoc) => mergeCRDTDoc(prevDoc, incomingDelta));
      updateVectorClockFromDoc(incomingDelta);
      setOpCounter((prev) => prev + incomingDelta.length);
    });

    socket.on('receive-sync-state', (payload: { fullDoc: CRDTDocument; clock: VectorClock }) => {
      setDocumentState((prevDoc) => {
        const merged = mergeCRDTDoc(prevDoc, payload.fullDoc);
        const incomingIds = new Set(payload.fullDoc.map((c) => c.id));

        const prunedAwareDoc = merged.filter((charObj) => {
          if (incomingIds.has(charObj.id)) return true;
          const remoteKnownClock = payload.clock[charObj.peerId] || 0;
          if (charObj.logicalClock <= remoteKnownClock) return false;
          return true;
        });

        return prunedAwareDoc;
      });

      setVectorClock((prev) => {
        const updated = { ...prev };
        Object.entries(payload.clock).forEach(([peer, time]) => {
          if (time > (updated[peer] || 0)) updated[peer] = time as number;
        });
        return updated;
      });
      updateVectorClockFromDoc(payload.fullDoc);
    });

    socket.on('prune-tombstones', (prunedIds: string[]) => {
      setDocumentState((prevDoc) => {
        const idSet = new Set(prunedIds);
        return prevDoc.filter((charObj) => !idSet.has(charObj.id));
      });
    });

    socket.on('heartbeat-ack', (data: { peerId: string; clock: number }) => {
      setVectorClock((prevVC) => {
        const currentMax = prevVC[data.peerId] || 0;
        if (data.clock > currentMax) {
          return { ...prevVC, [data.peerId]: data.clock };
        }
        return prevVC;
      });
    });

    socket.on('request-peer-state', () => {
      socket.emit('respond-sync', {
        fullDoc: docStateRef.current,
        clock: vcRef.current,
      });
    });

    socket.on('cluster-reset-received', async () => {
      await localforage.removeItem(DOC_KEY);
      await localforage.removeItem(VC_KEY);

      const resetVC = { [LOCAL_PEER_ID]: 0 };
      setDocumentState([]);
      setVectorClock(resetVC);
      setOpCounter(0);
      setTotalPrunedCount(0);
      setLastPruneLog("Cluster state wiped by global reset command.");
      telemetryHistory.current = [];
      totalOpsFired.current = 0;
      setLogCount(0);

      await localforage.setItem(VC_KEY, resetVC);
    });

    return () => {
      socket.off('connect', performHandshake);
      socket.off('active-peers-update');
      socket.off('receive-operation');
      socket.off('receive-sync-state');
      socket.off('prune-tombstones');
      socket.off('heartbeat-ack');
      socket.off('request-peer-state');
      socket.off('cluster-reset-received');
    };
  }, [isLoaded]);

  // Periodic heartbeat broadcast to advance causal stability clocks across idle peers
  useEffect(() => {
    if (!isLoaded) return;
    const heartbeatInterval = setInterval(() => {
      socket.emit('heartbeat-ack', {
        peerId: LOCAL_PEER_ID,
        clock: localClockRef.current,
      });
    }, 2000);
    return () => clearInterval(heartbeatInterval);
  }, [isLoaded]);

  //----------------Telemetry Capture & Benchmark Logging-------------------
  /**
   * Records real-time memory telemetry and appends structured benchmark snapshots
   * (JS heap MB, tombstone count, and chunk execution latency) to the history log.
   */
  const captureTelemetry = (
    currentDoc: CRDTDocument,
    addedOpsCount: number,
    isBenchmark: boolean = false,
    chunkLatencyMs: number = 0
  ) => {
    totalOpsFired.current += addedOpsCount;
    const telemetry = getLiveMemoryTelemetry();
    setRamStats(telemetry);

    if (!isBenchmark) return;
    const visible = evaluateVisibleText(currentDoc);
    const tombstones = currentDoc.filter((c) => c.state === 'deleted').length;

    telemetryHistory.current.push({
      opSequence: totalOpsFired.current,
      jsHeapMB: telemetry.usedMB,
      memoryLimitMB: telemetry.limitMB,
      usagePercent: telemetry.usagePercent,
      totalObjects: currentDoc.length,
      tombstones: tombstones,
      visibleChars: visible.length,
      raapEnabled: raapEnabled,
      chunkLatencyMs: chunkLatencyMs,
    });
    setLogCount(telemetryHistory.current.length);
  };

  //----------------Interactive Operation Processing-------------------
  const processOperations = (
    newDoc: CRDTDocument,
    delta: CRDTDocument,
    addedOpsCount: number,
    isBenchmark: boolean = false,
    skipTelemetry: boolean = false
  ) => {
    setDocumentState(newDoc);
    socket.emit('send-operation', delta);

    if (raapEnabled) {
      setOpCounter((prev) => prev + addedOpsCount);
    } else {
      setLastPruneLog("[Baseline Mode] RAAP is Disabled.");
    }

    if (!skipTelemetry) captureTelemetry(newDoc, addedOpsCount, isBenchmark);
    return newDoc;
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newText = e.target.value;
    if (newText.length === visibleText.length) return;

    let updatedDoc = [...documentState];
    let delta: CRDTDocument = [];

    const currentHighestClock = Math.max(0, ...Object.values(vectorClock));
    const nextClock = currentHighestClock + 1;

    if (newText.length > visibleText.length) {
      const lastChar = updatedDoc.length > 0 ? updatedDoc[updatedDoc.length - 1] : null;
      const newChar = createCRDTChar(newText.slice(-1), LOCAL_PEER_ID, nextClock, lastChar?.id || null);
      updatedDoc.push(newChar);
      delta = [newChar];
      setVectorClock((prev) => ({ ...prev, [LOCAL_PEER_ID]: nextClock }));
    } else {
      for (let i = updatedDoc.length - 1; i >= 0; i--) {
        if (updatedDoc[i].state === 'active') {
          updatedDoc[i] = {
            ...updatedDoc[i],
            state: 'deleted',
            peerId: LOCAL_PEER_ID,
            logicalClock: nextClock,
          };
          delta = [updatedDoc[i]];
          setVectorClock((prev) => ({ ...prev, [LOCAL_PEER_ID]: nextClock }));
          break;
        }
      }
    }

    if (delta.length > 0) processOperations(updatedDoc, delta, 1, false);
  };

  //----------------Automated Stress Test & Latency Benchmarking-------------------
  /**
   * Executes a configurable series of high-volume stress cycles (each comprising
   * 15,000 insertions + 15,000 deletions in 3,000-operation chunks). Measures true
   * end-to-end chunk processing latency—including CRDT delta creation, visible state
   * extraction (O(N) tombstone traversal), and synchronous RAAP threshold pruning—
   * while enforcing an inter-cycle cooldown delay for V8 GC and socket recovery.
   */
  const runStressTest = async () => {
    if (currentCycleProgress > 0) return;

    isBenchmarking.current = true;
    abortBenchmarkRef.current = false;

    const totalCycles = Math.max(1, batchCycles);
    const cooldownMs = Math.max(0, interCycleDelayMs);
    const chunkSize = 3000;
    const totalOps = 15000;
    const sampleChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ";

    let liveDoc = [...documentState];
    let currentClock = Math.max(0, ...Object.values(vectorClock));

    try {
      // V8 JIT Warm-up pass (prevents artificial cold-start latency spike on Cycle 1)
      if (totalOpsFired.current === 0) {
        const warmDoc = [createCRDTChar('a', LOCAL_PEER_ID, 1, null)];
        evaluateVisibleText(warmDoc);
        executeRAAPPruning(warmDoc, { [LOCAL_PEER_ID]: 1 }, activePeers);
      }

      // Execute N consecutive 30,000-operation benchmark cycles
      for (let cycle = 1; cycle <= totalCycles; cycle++) {
        if (abortBenchmarkRef.current) {
          setLastPruneLog(`[Benchmark Stopped] Halted manually after ${cycle - 1} of ${totalCycles} cycles.`);
          break;
        }

        setCurrentCycleProgress(cycle);

        let totalLatencyAccumulator = 0;
        let totalChunksProcessed = 0;
        let purgedInThisCycle = 0;

        // Phase 1: High-Volume Character Insertions
        for (let i = 0; i < totalOps; i += chunkSize) {
          const startTime = performance.now();

          const currentChunkSize = Math.min(chunkSize, totalOps - i);
          const delta: CRDTDocument = [];

          for (let j = 0; j < currentChunkSize; j++) {
            currentClock++;
            const randomChar = sampleChars[Math.floor(Math.random() * sampleChars.length)];
            const lastChar = liveDoc.length > 0 ? liveDoc[liveDoc.length - 1] : null;
            const newChar = createCRDTChar(randomChar, LOCAL_PEER_ID, currentClock, lastChar?.id || null);
            liveDoc.push(newChar);
            delta.push(newChar);
          }

          // Measure O(N) visible text extraction across accumulated active + tombstone nodes
          evaluateVisibleText(liveDoc);

          // Evaluate RAAP memory threshold and execute pruning sweep synchronously inside timer
          if (raapEnabled) {
            const telemetry = getLiveMemoryTelemetry();
            if (telemetry.usagePercent >= DEFAULT_RAAP_CONFIG.memoryThresholdPercent) {
              const updatedVC = { ...vectorClock, [LOCAL_PEER_ID]: currentClock };
              const pruneRes = executeRAAPPruning(liveDoc, updatedVC, activePeers);
              if (pruneRes.success && pruneRes.prunedCount > 0) {
                liveDoc = pruneRes.prunedDoc;
                purgedInThisCycle += pruneRes.prunedCount;
                socket.emit('prune-tombstones', pruneRes.prunedIds);
              }
            }
          }

          socket.emit('send-operation', delta);

          const endTime = performance.now();
          totalLatencyAccumulator += endTime - startTime;
          totalChunksProcessed++;

          // Yield main thread briefly (20ms) between chunks
          await new Promise((r) => setTimeout(r, 20));
        }

        // Phase 2: High-Volume Character Deletions (Tombstone Generation)
        for (let i = 0; i < totalOps; i += chunkSize) {
          const startTime = performance.now();

          const currentChunkSize = Math.min(chunkSize, totalOps - i);
          const delta: CRDTDocument = [];
          let deletedCount = 0;

          for (let j = liveDoc.length - 1; j >= 0 && deletedCount < currentChunkSize; j--) {
            if (liveDoc[j].state === 'active') {
              currentClock++;
              liveDoc[j] = { ...liveDoc[j], state: 'deleted', peerId: LOCAL_PEER_ID, logicalClock: currentClock };
              delta.push(liveDoc[j]);
              deletedCount++;
            }
          }

          // Measure O(N) visible text extraction over accumulated tombstones
          evaluateVisibleText(liveDoc);

          // Trigger RAAP pruning sweep if RAM threshold (>= 40%) is crossed during deletions
          if (raapEnabled) {
            const telemetry = getLiveMemoryTelemetry();
            if (telemetry.usagePercent >= DEFAULT_RAAP_CONFIG.memoryThresholdPercent) {
              const updatedVC = { ...vectorClock, [LOCAL_PEER_ID]: currentClock };
              const pruneRes = executeRAAPPruning(liveDoc, updatedVC, activePeers);
              if (pruneRes.success && pruneRes.prunedCount > 0) {
                liveDoc = pruneRes.prunedDoc;
                purgedInThisCycle += pruneRes.prunedCount;
                socket.emit('prune-tombstones', pruneRes.prunedIds);
              }
            }
          }

          socket.emit('send-operation', delta);

          const endTime = performance.now();
          totalLatencyAccumulator += endTime - startTime;
          totalChunksProcessed++;

          await new Promise((r) => setTimeout(r, 20));
        }

        // Log one aggregated telemetry point for this completed 30,000-op cycle
        const averageLatencyMs = totalLatencyAccumulator / totalChunksProcessed;
        captureTelemetry(liveDoc, totalOps * 2, true, Number(averageLatencyMs.toFixed(2)));

        // Refresh live React UI telemetry after each cycle
        const finalVC = { ...vectorClock, [LOCAL_PEER_ID]: currentClock };
        setVectorClock(finalVC);
        setDocumentState([...liveDoc]);

        if (purgedInThisCycle > 0) {
          setTotalPrunedCount((prev) => prev + purgedInThisCycle);
          setLastPruneLog(`[Cycle ${cycle}/${totalCycles} RAAP] Purged ${purgedInThisCycle} tombstones.`);
        } else if (!raapEnabled) {
          setLastPruneLog(`[Cycle ${cycle}/${totalCycles} Baseline] RAAP is Disabled.`);
        }

        // Inter-cycle cooldown delay: allows V8 GC and Socket.IO buffers to settle before next cycle
        if (cycle < totalCycles && cooldownMs > 0) {
          await new Promise((r) => setTimeout(r, cooldownMs));
        }
      }
    } finally {
      isBenchmarking.current = false;
      abortBenchmarkRef.current = false;
      setCurrentCycleProgress(0);
      setOpCounter(0);
      setDocumentState([...liveDoc]);
    }
  };

  //----------------Benchmark Dataset Serialization & CSV Export-------------------
  /**
   * Serializes accumulated benchmark telemetry into a timestamped CSV file
   * for statistical comparison between Baseline and RAAP experimental trials.
   */
  const exportCSV = () => {
    if (telemetryHistory.current.length === 0) return;
    const headers = [
      "Total_Ops_Fired",
      "JS_Heap_MB",
      "Memory_Limit_MB",
      "Usage_Percent",
      "Total_Objects",
      "Tombstones",
      "Visible_Chars",
      "RAAP_Enabled",
      "Chunk_Latency_ms",
    ];
    const rows = telemetryHistory.current.map((point) => [
      point.opSequence,
      point.jsHeapMB,
      point.memoryLimitMB,
      point.usagePercent,
      point.totalObjects,
      point.tombstones,
      point.visibleChars,
      point.raapEnabled,
      point.chunkLatencyMs,
    ]);
    const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map((e) => e.join(","))].join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `RAAP_Benchmark_Data_${LOCAL_PEER_ID}_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  //----------------Cluster State Reset Handler-------------------
  const handleResetState = () => {
    if (!window.confirm("Are you sure you want to wipe local IndexedDB and reset state across ALL peers in the cluster?")) return;
    socket.emit('hard-reset-cluster');
  };

  //----------------Memoized CRDT Internal State Visualizer-------------------
  const visualizerContent = useMemo(() => {
    const previewLimit = 2500;
    const subset = documentState.slice(-previewLimit);
    if (subset.length === 0) return null;
    const chunks = [];
    let currentChunk = { state: subset[0].state, text: '' };
    for (const charObj of subset) {
      if (charObj.state === currentChunk.state) {
        currentChunk.text += charObj.char;
      } else {
        chunks.push(currentChunk);
        currentChunk = { state: charObj.state, text: charObj.char };
      }
    }
    chunks.push(currentChunk);

    return (
      <>
        {documentState.length > previewLimit && (
          <div style={{ color: '#888', fontStyle: 'italic', marginBottom: '8px' }}>
            ... (Display capped to prevent UI lag. Showing last {previewLimit} of {documentState.length} metadata objects) ...
          </div>
        )}
        {chunks.map((chunk, idx) => (
          <span
            key={idx}
            style={
              chunk.state === 'deleted'
                ? { color: '#dc3545', textDecoration: 'line-through', backgroundColor: '#f8d7da', padding: '0 2px', borderRadius: '2px' }
                : { color: '#212529', padding: '0 2px' }
            }
          >
            {chunk.text}
          </span>
        ))}
      </>
    );
  }, [documentState]);

  //----------------Prototype User Interface Render-------------------
  if (!isLoaded) return <div style={{ padding: '20px', fontFamily: 'sans-serif' }}>Initializing IndexedDB peer storage...</div>;

  return (
    <div style={{ padding: '20px', fontFamily: 'sans-serif', maxWidth: '800px', margin: '0 auto' }}>
      <h1>RAAP-Enabled CRDT Editor</h1>
      <p>Autonomous Resource-Aware Adaptive Pruning Engine</p>

      <div style={{ padding: '10px', background: '#e0f7fa', borderRadius: '4px', marginBottom: '15px', fontSize: '14px' }}>
        <div><strong>Current Node Identity:</strong> <span style={{ color: '#00796b', fontWeight: 'bold' }}>{LOCAL_PEER_ID}</span></div>
        <div><strong>Local Sequence Clock:</strong> {vectorClock[LOCAL_PEER_ID] || 0}</div>
        <div style={{ marginTop: '5px', paddingTop: '5px', borderTop: '1px solid #b2ebf2' }}>
          <strong>Active Cluster Peers ({activePeers.length}):</strong> <span style={{ color: '#004d40' }}>{activePeers.join(', ') || 'Connecting...'}</span>
        </div>
      </div>

      <div style={{ marginBottom: '15px', display: 'flex', gap: '10px', alignItems: 'center' }}>
        <label style={{ fontWeight: 'bold' }}>
          <input type="checkbox" checked={raapEnabled} onChange={(e) => setRaapEnabled(e.target.checked)} />
          Enable RAAP Autonomous Pruning Engine
        </label>
      </div>

      <label style={{ fontWeight: 'bold', fontSize: '14px' }}>User Visible Text Area:</label>
      <textarea
        value={visibleText}
        onChange={handleTextChange}
        style={{ width: '100%', height: '100px', fontSize: '16px', padding: '10px', marginBottom: '10px' }}
        placeholder="Type text or click the benchmark button below..."
      />

      <label style={{ fontWeight: 'bold', fontSize: '14px', color: '#555' }}>Internal CRDT State (Active & Tombstones):</label>
      <div style={{ width: '100%', height: '150px', overflowY: 'auto', fontSize: '14px', padding: '10px', backgroundColor: '#e9ecef', border: '1px solid #ced4da', borderRadius: '4px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontFamily: 'monospace' }}>
        {visualizerContent}
      </div>

      {/* Benchmark Batch Configuration Controls */}
      <div style={{ display: 'flex', gap: '15px', marginTop: '15px', padding: '10px', background: '#f8f9fa', border: '1px solid #dee2e6', borderRadius: '4px', alignItems: 'center', fontSize: '14px' }}>
        <label style={{ fontWeight: 'bold' }}>
          Batch Cycles (×30k ops):{' '}
          <input
            type="number"
            min={1}
            max={100}
            value={batchCycles}
            disabled={currentCycleProgress > 0}
            onChange={(e) => setBatchCycles(Number(e.target.value))}
            style={{ width: '65px', padding: '4px 6px', marginLeft: '4px', borderRadius: '4px', border: '1px solid #ced4da' }}
          />
        </label>

        <label style={{ fontWeight: 'bold' }}>
          Inter-Cycle Delay (ms):{' '}
          <input
            type="number"
            min={0}
            max={10000}
            step={100}
            value={interCycleDelayMs}
            disabled={currentCycleProgress > 0}
            onChange={(e) => setInterCycleDelayMs(Number(e.target.value))}
            style={{ width: '75px', padding: '4px 6px', marginLeft: '4px', borderRadius: '4px', border: '1px solid #ced4da' }}
          />
        </label>

        <span style={{ color: '#555', marginLeft: 'auto' }}>
          Total Workload: <strong>{(Math.max(1, batchCycles) * 30000).toLocaleString()} ops</strong>
        </span>
      </div>

      {/* Benchmark Execution Action Bar */}
      <div style={{ display: 'flex', gap: '10px', marginTop: '10px' }}>
        <button
          onClick={runStressTest}
          disabled={currentCycleProgress > 0}
          style={{
            flex: 2,
            padding: '12px',
            background: currentCycleProgress > 0 ? '#e4606d' : '#dc3545',
            color: '#fff',
            border: 'none',
            borderRadius: '4px',
            cursor: currentCycleProgress > 0 ? 'not-allowed' : 'pointer',
            fontWeight: 'bold',
          }}
        >
          {currentCycleProgress > 0
            ? `Running Cycle ${currentCycleProgress} / ${batchCycles}...`
            : `Run Stress Test (${batchCycles} × 30k Ops)`}
        </button>

        {currentCycleProgress > 0 && (
          <button
            onClick={() => { abortBenchmarkRef.current = true; }}
            style={{ flex: 0.7, padding: '12px', background: '#ffc107', color: '#212529', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
          >
            Stop
          </button>
        )}

        <button onClick={exportCSV} disabled={currentCycleProgress > 0} style={{ flex: 1, padding: '12px', background: '#28a745', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}>
          Export CSV ({logCount} pts)
        </button>
        <button onClick={handleResetState} disabled={currentCycleProgress > 0} style={{ flex: 1, padding: '12px', background: '#6c757d', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}>
          Reset State
        </button>
      </div>

      <div style={{ marginTop: '15px', padding: '15px', background: '#f5f5f5', borderRadius: '6px', border: '1px solid #ccc' }}>
        <h3>Live Research Telemetry</h3>
        <ul>
          <li><strong>Visible Characters:</strong> {visibleText.length}</li>
          <li><strong>Total Metadata Objects:</strong> {documentState.length}</li>
          <li><strong>Hidden Tombstones:</strong> {tombstoneCount} ({bloatRatio}% document bloat)</li>
          <li><strong>Cumulative Tombstones Purged:</strong> {totalPrunedCount}</li>
          <li><strong>JS Heap Usage:</strong> {ramStats.usedMB} MB / {ramStats.limitMB} MB ({ramStats.usagePercent}%)</li>
          <li><strong>Ops Until Next Auto-Check:</strong> {raapEnabled ? Math.max(0, DEFAULT_RAAP_CONFIG.opCounterThreshold - opCounter) : 'N/A'}</li>
          <li><strong>Engine Status:</strong> <em>{lastPruneLog}</em></li>
        </ul>
      </div>
    </div>
  );
}