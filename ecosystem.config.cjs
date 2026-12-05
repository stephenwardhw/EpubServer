const pkg = require('./package.json');

module.exports = {
  apps: [
    {
      name: 'folio-book-server',
      script: 'node_modules/.bin/tsx',
      args: 'server.ts',
      version: process.env.BUILD_VERSION || pkg.version || '1.2.0',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: process.env.PORT || 3000,
        BUILD_VERSION: process.env.BUILD_VERSION || pkg.version || '1.2.0',
      },
    },
  ],
};
