import { Route, Routes } from "react-router";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { HostConsole } from "./pages/HostConsole.js";
import { JoinRoom } from "./pages/JoinRoom.js";
import { LandingPage } from "./pages/LandingPage.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
import { PocHost } from "./pages/PocHost.js";
import { PocSpeaker } from "./pages/PocSpeaker.js";
import { PrivacyPage } from "./pages/PrivacyPage.js";
import { ProjectorView } from "./pages/ProjectorView.js";

export function App() {
  return (
    <ErrorBoundary>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/host/:roomId" element={<HostConsole />} />
        <Route path="/join/:code" element={<JoinRoom />} />
        <Route path="/projector/:roomId" element={<ProjectorView />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        {import.meta.env.DEV && <Route path="/poc/host" element={<PocHost />} />}
        {import.meta.env.DEV && <Route path="/poc/speaker" element={<PocSpeaker />} />}
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </ErrorBoundary>
  );
}
