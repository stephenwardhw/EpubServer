const path = require('path');
const dotenv = require('dotenv');
const pkg = require('./package.json');

// Load .env from project root so PORT and BUILD_VERSION are picked up by PM2
dotenv.config({ path: path.resolve(__dirname, '.env') });

const buildVersion =
  pkg.version && /^\d+\.\d+\.\d+$/.test(String(pkg.version).trim())
    ? String(pkg.version).trim()
    : process.env.BUILD_VERSION && /^\d+\.\d+\.\d+$/.test(process.env.BUILD_VERSION.trim())
      ? process.env.BUILD_VERSION.trim()
      : '1.2.0';

const envConfig = {
  NODE_ENV: 'production',
};

if (process.env.PORT) {
  envConfig.PORT = process.env.PORT;
}

module.exports = {
  apps: [
    {
      name: 'bookshelf',
      script: './server.ts',
      cwd: __dirname,
      interpreter: 'node',
      node_args: '--import tsx',
      version: buildVersion,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      merge_logs: true,
      max_memory_restart: '512M',
      env: envConfig,
    },
  ],
};
