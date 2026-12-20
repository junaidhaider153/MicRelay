import { Route, Routes } from "react-router";
import { HostConsole } from "./pages/HostConsole.js";
import { JoinRoom } from "./pages/JoinRoom.js";
import { LandingPage } from "./pages/LandingPage.js";
import { PocHost } from "./pages/PocHost.js";
import { PocSpeaker } from "./pages/PocSpeaker.js";
import { ProjectorView } from "./pages/ProjectorView.js";

export function App() {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/host/:roomId" element={<HostConsole />} />
      <Route path="/join/:code" element={<JoinRoom />} />
      <Route path="/projector/:roomId" element={<ProjectorView />} />
      {import.meta.env.DEV && <Route path="/poc/host" element={<PocHost />} />}
      {import.meta.env.DEV && <Route path="/poc/speaker" element={<PocSpeaker />} />}
      <Route path="*" element={<LandingPage />} />
    </Routes>
  );
}
