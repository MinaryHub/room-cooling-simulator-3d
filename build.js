import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const distDir = path.join(__dirname, 'dist');
const publicDir = path.join(__dirname, 'public');
const threeSrc = path.join(__dirname, 'node_modules', 'three');
const threeDest = path.join(distDir, 'vendor', 'three');

fs.rmSync(distDir, { recursive: true, force: true });
fs.cpSync(publicDir, distDir, { recursive: true });

fs.mkdirSync(path.join(threeDest, 'build'), { recursive: true });
fs.cpSync(
  path.join(threeSrc, 'build', 'three.module.js'),
  path.join(threeDest, 'build', 'three.module.js')
);
if (fs.existsSync(path.join(threeSrc, 'build', 'three.core.js'))) {
  fs.cpSync(
    path.join(threeSrc, 'build', 'three.core.js'),
    path.join(threeDest, 'build', 'three.core.js')
  );
}

fs.mkdirSync(path.join(threeDest, 'examples', 'jsm', 'controls'), { recursive: true });
fs.cpSync(
  path.join(threeSrc, 'examples', 'jsm', 'controls', 'OrbitControls.js'),
  path.join(threeDest, 'examples', 'jsm', 'controls', 'OrbitControls.js')
);

console.log('Static bundle built successfully into ./dist');
