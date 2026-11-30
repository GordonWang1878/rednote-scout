import path from 'node:path';

/**
 * How to start the app from its root (the folder holding package.json and dist/): from a source checkout
 * through the project's Electron, or, when the root lies inside a packaged bundle
 * (".../Rednote Scout.app/Contents/Resources/app"), through the bundle's own executable, which already
 * knows where its app is.
 */
export function appCommand(root: string): { command: string; args: string[]; packaged: boolean } {
  const marker = '.app/Contents/Resources/';
  const i = root.indexOf(marker);
  if (i >= 0) {
    const bundle = root.slice(0, i + '.app'.length);
    return { command: path.join(bundle, 'Contents', 'MacOS', path.basename(bundle, '.app')), args: [], packaged: true };
  }
  return { command: path.join(root, 'node_modules', '.bin', 'electron'), args: [root], packaged: false };
}
