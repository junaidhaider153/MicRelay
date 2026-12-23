import { Suspense, lazy } from "react";
import { Route, Routes } from "react-router";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { LoadingView } from "./components/LoadingView.js";
import { LandingPage } from "./pages/LandingPage.js";

const HostConsole = lazy(() =>
  import("./pages/HostConsole.js").then((m) => ({ default: m.HostConsole }))
);
const JoinRoom = lazy(() =>
  import("./pages/JoinRoom.js").then((m) => ({ default: m.JoinRoom }))
);
const ProjectorView = lazy(() =>
  import("./pages/ProjectorView.js").then((m) => ({ default: m.ProjectorView }))
);
const PrivacyPage = lazy(() =>
  import("./pages/PrivacyPage.js").then((m) => ({ default: m.PrivacyPage }))
);
const NotFoundPage = lazy(() =>
  import("./pages/NotFoundPage.js").then((m) => ({ default: m.NotFoundPage }))
);
const PocHost = lazy(() =>
  import("./pages/PocHost.js").then((m) => ({ default: m.PocHost }))
);
const PocSpeaker = lazy(() =>
  import("./pages/PocSpeaker.js").then((m) => ({ default: m.PocSpeaker }))
);

export function App() {
  return (
    <ErrorBoundary>
      <Suspense fallback={<LoadingView />}>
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
      </Suspense>
    </ErrorBoundary>
  );
}
