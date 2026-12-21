import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The dashboard is served under /jira/ both directly and through the Rails dev proxy.
export default defineConfig({
  base: '/jira/',
  plugins: [react()],
});
