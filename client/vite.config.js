import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../build',
    emptyOutDir: true,
  },
  server: {
    host: process.env.HOST || '0.0.0.0',
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        configure: (proxy) => {
          proxy.on('start', (request) => {
            request.headers['x-forwarded-for'] = request.socket.remoteAddress;
            request.headers['x-forwarded-proto'] = request.socket.encrypted ? 'https' : 'http';
            delete request.headers['x-forwarded-port'];
            delete request.headers.forwarded;
            if (request.headers.host) {
              request.headers['x-forwarded-host'] = request.headers.host;
            } else {
              delete request.headers['x-forwarded-host'];
            }
          });
        },
      },
    },
  },
});
