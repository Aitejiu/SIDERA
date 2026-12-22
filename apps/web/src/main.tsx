import { createRoot } from 'react-dom/client';
import { App } from './shell/AppShell';
import './shared/style.css';
import './shared/workspace.css';
import './shared/studio.css';
import './panels/task-space/space.css';
import './shared/dialogs.css';
import './panels/remote-access/remote.css';
import './panels/federation/federation.css';
export { App };

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) createRoot(rootEl).render(<App />);
