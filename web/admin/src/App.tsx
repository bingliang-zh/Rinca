import { lazy, Suspense, type ReactNode } from 'react';
import { PageLoadingProvider } from '@hub/shared';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import { UnsavedChangesProvider } from './unsavedChanges';
import { Layout } from './Layout';
import { Dashboard } from './pages/Dashboard';

const ProvidersCatalog = lazy(() => import('./pages/ProvidersCatalog').then((m) => ({ default: m.ProvidersCatalog })));
const UsageCatalog = lazy(() => import('./pages/UsageCatalog').then((m) => ({ default: m.UsageCatalog })));
const PricingCatalog = lazy(() => import('./pages/PricingCatalog').then((m) => ({ default: m.PricingCatalog })));
const ComfyUIOperations = lazy(() => import('./pages/ComfyUIOperations').then((m) => ({ default: m.ComfyUIOperations })));
const HardwareMonitor = lazy(() => import('./pages/HardwareMonitor').then((m) => ({ default: m.HardwareMonitor })));

const lazyRoute = (node: ReactNode) => <Suspense fallback={null}>{node}</Suspense>;

function AdminFrame() {
  return <PageLoadingProvider><UnsavedChangesProvider><Layout /></UnsavedChangesProvider></PageLoadingProvider>;
}
const router = createBrowserRouter([{ element: <AdminFrame />, children: [
  { path: '/', element: <Dashboard /> },
  { path: '/providers', element: lazyRoute(<ProvidersCatalog />) },
  { path: '/providers/extra', element: lazyRoute(<ProvidersCatalog />) },
  { path: '/usage', element: lazyRoute(<UsageCatalog />) },
  { path: '/pricing', element: lazyRoute(<PricingCatalog />) },
  { path: '/llm', element: <Navigate to="/usage" replace /> },
  { path: '/services', element: <Navigate to="/providers/extra" replace /> },
  { path: '/comfyui', element: lazyRoute(<ComfyUIOperations />) },
  { path: '/hardware', element: lazyRoute(<HardwareMonitor />) },
  { path: '/hardware/history', element: lazyRoute(<HardwareMonitor />) },
]}], { basename: '/admin' });

export function App() { return <RouterProvider router={router} />; }
