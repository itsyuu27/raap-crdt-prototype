// server/index.ts
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';

const app = express();
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: "http://localhost:5173",
    methods: ["GET", "POST"]
  },
  maxHttpBufferSize: 1e8 // 100 MB buffer limit (Crucial for high-load stress testing)
});

// Track active peers in the network
const activePeers = new Set<string>();

io.on('connection', (socket) => {
  console.log(`User connected: ${socket.id}`);

  // 1. Peer announces its presence on startup/reconnect
  socket.on('peer-join', (peerId: string) => {
    socket.data.peerId = peerId; // Attach peerId to this socket session
    activePeers.add(peerId);
    console.log(`Peer joined: ${peerId}. Total active: ${activePeers.size}`);
    
    // Broadcast the updated roster to all clients
    io.emit('active-peers-update', Array.from(activePeers));
  });

  // 2. Broadcast operation deltas across all connected tabs
  socket.on('send-operation', (crdtDocument) => {
    socket.broadcast.emit('receive-operation', crdtDocument);
  });

  // --- PHASE 3 ADDITION: Relay full pruned state replacement ---
  socket.on('prune-tombstones', (prunedIds: string[]) => {
    socket.broadcast.emit('prune-tombstones', prunedIds);
  });

  // --- PHASE 4 ADDITION: Relay Heartbeat ACKs to unlock idle vector clocks ---
  socket.on('heartbeat-ack', (data) => {
    socket.broadcast.emit('heartbeat-ack', data);
  });

  // 3. Sync request for catching up offline/reconnecting peers
  socket.on('request-sync', () => {
    socket.broadcast.emit('request-peer-state');
  });

  // --- UPDATED: Route the sync payload to the dedicated pruning-aware sync listener ---
  socket.on('respond-sync', (syncPayload) => {
    // Relay the full state and vector clock to catch up the reconnecting client
    socket.broadcast.emit('receive-sync-state', syncPayload);
  });

  // --- ADDED: Global Cluster Reset Handler ---
  socket.on('hard-reset-cluster', () => {
    console.log('Cluster reset triggered by peer');
    io.emit('cluster-reset-received');
  });

  // 4. Handle abrupt window close or network drop
  socket.on('disconnect', () => {
    console.log(`User disconnected: ${socket.id}`);
    
    if (socket.data.peerId) {
      activePeers.delete(socket.data.peerId);
      console.log(`Peer left: ${socket.data.peerId}. Total active: ${activePeers.size}`);
      
      // Update everyone else on the new roster
      io.emit('active-peers-update', Array.from(activePeers));
    }
  });
});

const PORT = 3001;
httpServer.listen(PORT, () => {
  console.log(`CRDT Sync Server running on http://localhost:${PORT}`);
});