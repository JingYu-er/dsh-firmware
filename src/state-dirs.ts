/**
 * 插件状态目录名（S491）：`.dsh-firmware` 是新的规范目录，`.dsh-stm32` 仍兼容。
 *
 * 路径函数统一先看新路径、再退回旧路径；两者都不存在时返回新路径（写入建新目录）。
 * 这样老工程/老配置继续原地可用，不需要搬运可能很大的旧状态目录；新建工程与
 * 新的状态文件落在新目录里。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/** 当前规范的状态目录名。 */
export const STATE_DIR = ".dsh-firmware";
/** 旧版本使用的状态目录名，只做兼容读取与原地续写。 */
export const LEGACY_STATE_DIR = ".dsh-stm32";

/** 两个候选路径：新路径已存在用新；否则旧路径存在用旧；否则用新。 */
export function preferStatePath(primary: string, legacy: string): string {
  if (existsSync(primary)) return primary;
  if (existsSync(legacy)) return legacy;
  return primary;
}

/** 某个根目录下的状态路径（根可以是工程根，也可以是用户主目录）。 */
export function statePath(root: string, ...parts: string[]): string {
  return preferStatePath(join(root, STATE_DIR, ...parts), join(root, LEGACY_STATE_DIR, ...parts));
}

/** 状态目录本身（不带文件）；语义同 statePath。 */
export function stateDir(root: string): string {
  return preferStatePath(join(root, STATE_DIR), join(root, LEGACY_STATE_DIR));
}
