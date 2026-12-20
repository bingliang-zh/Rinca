import { PageLoadingProvider } from '@hub/shared';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import { UnsavedChangesProvider } from './unsavedChanges';
import { Layout } from './Layout';
import { Dashboard } from './pages/Dashboard';
import { ProvidersCatalog } from './pages/ProvidersCatalog';
import { UsageCatalog } from './pages/UsageCatalog';
import { PricingCatalog } from './pages/PricingCatalog';
import { ComfyUIOperations } from './pages/ComfyUIOperations';
import { HardwareMonitor } from './pages/HardwareMonitor';

function AdminFrame() {
  return <PageLoadingProvider><UnsavedChangesProvider><Layout /></UnsavedChangesProvider></PageLoadingProvider>;
}
const router = createBrowserRouter([{ element: <AdminFrame />, children: [
  { path: '/', element: <Dashboard /> },
  { path: '/providers', element: <ProvidersCatalog /> },
  { path: '/providers/extra', element: <ProvidersCatalog /> },
  { path: '/usage', element: <UsageCatalog /> },
  { path: '/pricing', element: <PricingCatalog /> },
  { path: '/llm', element: <Navigate to="/usage" replace /> },
  { path: '/services', element: <Navigate to="/providers/extra" replace /> },
  { path: '/comfyui', element: <ComfyUIOperations /> },
  { path: '/hardware', element: <HardwareMonitor /> },
  { path: '/hardware/history', element: <HardwareMonitor /> },
]}], { basename: '/admin' });

export function App() { return <RouterProvider router={router} />; }
