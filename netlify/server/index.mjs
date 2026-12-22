// Netlify Server entry point (ADR-028).
// apps/api/dist/server.js runs boot recovery (ReaperService + SocketGateway presence)
// and binds httpServer + Socket.IO on process.env.PORT.
import "../../apps/api/dist/server.js";
