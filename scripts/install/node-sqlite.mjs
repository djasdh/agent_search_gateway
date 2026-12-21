/** 探测 Node 运行时是否可用内置 node:sqlite 的 DatabaseSync（创建并关闭内存库）。 */
export function supportsBuiltinSqlite(proc = process) {
  try {
    const sqlite = proc.getBuiltinModule('node:sqlite');
    const db = new sqlite.DatabaseSync(':memory:');
    db.close();
    return true;
  } catch {
    return false;
  }
}
