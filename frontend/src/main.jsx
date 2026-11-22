import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import HealthPage from './pages/health/Page.jsx';
import VideoLibraryPage from './pages/videos/Page.jsx';
import DashboardPage from './pages/dashboard/Page.jsx';
import './styles/tokens.css';

const queryClient = new QueryClient();
const AiStudioPage = lazy(() => import('./pages/ai-studio/Page.jsx'));
const ShortsPage = lazy(() => import('./pages/shorts/Page.jsx'));
const EditorPage = lazy(() => import('./pages/editor/Page.jsx'));
const BrandStudioPage = lazy(() => import('./pages/brand-studio/Page.jsx'));
const SocialHubPage = lazy(() => import('./pages/social-hub/Page.jsx'));
const PlannerPage = lazy(() => import('./pages/planner/Page.jsx'));
const AnalyticsPage = lazy(() => import('./pages/analytics/Page.jsx'));

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<HealthPage />} />
          <Route path="/health" element={<HealthPage />} />
          <Route path="/videos" element={<VideoLibraryPage />} />
          <Route path="/editor/:id?" element={<Suspense fallback={<p>Loading editor…</p>}><EditorPage /></Suspense>} />
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/social-hub" element={<Suspense fallback={<p>Loading Social Hub…</p>}><SocialHubPage /></Suspense>} />
          <Route path="/planner" element={<Suspense fallback={<p>Loading planner…</p>}><PlannerPage /></Suspense>} />
          <Route path="/analytics" element={<Suspense fallback={<p>Loading analytics…</p>}><AnalyticsPage /></Suspense>} />
          <Route path="/brand-studio" element={<Suspense fallback={<p>Loading Brand Studio…</p>}><BrandStudioPage /></Suspense>} />
          <Route path="/shorts" element={<Suspense fallback={<p>Loading Shorts…</p>}><ShortsPage /></Suspense>} />
          <Route path="/ai-studio/:videoId?" element={
            <Suspense fallback={<p role="status">Loading AI Studio…</p>}><AiStudioPage /></Suspense>
          } />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
