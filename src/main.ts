import './styles/app.css';
import './styles/platter.css';
import { App } from './ui/app.ts';

const app = new App();
// Exposed for browser smoke tests and manual poking in DevTools.
(window as unknown as { loundscape: App }).loundscape = app;
