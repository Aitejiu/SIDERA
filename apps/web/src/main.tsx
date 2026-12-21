import * as React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/workbench.css';
import '@xterm/xterm/css/xterm.css';
import { WorkbenchShell } from './shell/WorkbenchShell';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <WorkbenchShell />
    </React.StrictMode>
  );
}
