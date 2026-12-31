import { createRoot, hydrateRoot } from 'react-dom/client';
import { adminPassword, mockApiKey } from '../../shared/src/standaloneSecret';

const admin = document.getElementById('admin-secret-input');
if (admin?.hasChildNodes()) hydrateRoot(admin, adminPassword);
else if (admin) createRoot(admin).render(adminPassword);
const mock = document.getElementById('mock-secret-input');
if (mock) createRoot(mock).render(mockApiKey);
