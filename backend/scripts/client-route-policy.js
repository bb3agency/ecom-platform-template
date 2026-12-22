const fs = require('fs');
const Module = require('module');
const path = require('path');

/**
 * Reads the client repo's own route declarations (src/modules/client/admin-route-policy.ts, see
 * src/common/auth/client-route-policy.ts). Returns empty lists when the repo has none.
 */
function readClientRoutePolicy(workspaceRoot = process.cwd()) {
  const file = path.join(workspaceRoot, 'src', 'modules', 'client', 'admin-route-policy.ts');
  if (!fs.existsSync(file)) {
    return { endpoints: [], withoutPermissionGuard: new Set() };
  }
  const ts = require('typescript');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(outputText, file);
  const policy = loaded.exports.clientRoutePolicy;
  if (!policy) {
    throw new Error(`${file} must export "clientRoutePolicy"`);
  }
  return {
    endpoints: policy.endpoints ?? [],
    withoutPermissionGuard: new Set((policy.withoutPermissionGuard ?? []).map((route) => `${route.method} ${route.path}`))
  };
}

module.exports = { readClientRoutePolicy };
