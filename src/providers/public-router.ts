/**
 * 多 provider 共享 firmware_* 路由。
 *
 * 只有被两个及以上 provider 声明的公共名才进入这里。路由器不解析各家的专有参数：
 * 它只合并参数 schema、按工程事实或 provider 选择候选、校验该候选真实接受的参数，
 * 再调用 provider 自己注册的原生工具定义，并在结果中附带选中的 provider。
 */

import { resolve } from "node:path";
import type { DshContext, JsonSchema, TextPart, ToolDefinition, ToolExec, WorkingDirectoryService } from "../types.js";
import type { FirmwareProvider } from "./contract.js";

/** 显式选择器；候选自身不得占用同名参数。 */
export const PUBLIC_ROUTER_SELECTOR = "provider";

export interface PublicRouteCandidate {
  readonly providerId: string;
  readonly displayName: string;
  readonly provider: Pick<FirmwareProvider, "detectProject">;
}

interface CandidateWithDefinition extends PublicRouteCandidate {
  readonly definition: ToolDefinition;
}

function cloneSchema(schema: JsonSchema): JsonSchema {
  return JSON.parse(JSON.stringify(schema)) as JsonSchema;
}

function constraintShape(schema: JsonSchema): string {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => !["description", "title", "default", "examples"].includes(key))
          .map(([key, item]) => [key, walk(item)]),
      );
    }
    return value;
  };
  return JSON.stringify(walk(schema));
}

function joinedDescription(
  previous: string | undefined,
  next: string | undefined,
  nextProvider: string,
): string | undefined {
  if (previous === undefined && next === undefined) return undefined;
  if (previous === undefined) return "[" + nextProvider + "] " + (next ?? "");
  if (next === undefined) return previous;
  return previous.replace(/[。；;]+$/u, "") + "；[" + nextProvider + "] " + next;
}

/**
 * 公共参数为各候选 parameter schema 的并集。完全同构的字段共用定义；约束不同
 * （例如 doctor.port 在 STM32 是 gdb 数字端口、在 ESP32 是 COM 字符串）用 oneOf
 * 表达并保留说明；必填只在所有候选都要求时保留。
 */
export function mergePublicParameters(publicName: string, candidates: readonly CandidateWithDefinition[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const providersByProperty = new Map<string, string[]>();
  for (const candidate of candidates) {
    const source = candidate.definition.parameters;
    if (source.type !== "object" || source.properties === undefined) {
      throw new Error("公共工具 " + publicName + " 的候选 " + candidate.providerId + " 必须使用 object 参数");
    }
    if (Object.prototype.hasOwnProperty.call(source.properties, PUBLIC_ROUTER_SELECTOR)) {
      throw new Error("公共工具 " + publicName + " 的候选 " + candidate.providerId + " 不得占用保留参数 " + PUBLIC_ROUTER_SELECTOR);
    }
    for (const [key, incoming] of Object.entries(source.properties)) {
      const previous = properties[key];
      if (previous === undefined) {
        properties[key] = { ...cloneSchema(incoming), description: joinedDescription(incoming.description, undefined, candidate.providerId) };
        providersByProperty.set(key, [candidate.providerId]);
        continue;
      }
      const owners = providersByProperty.get(key) ?? [];
      if (constraintShape(previous) === constraintShape(incoming)) {
        properties[key] = {
          ...previous,
          ...(previous.description !== undefined || incoming.description !== undefined
            ? { description: joinedDescription(previous.description, incoming.description, candidate.providerId) }
            : {}),
        };
      } else {
        const oneOf = previous.oneOf !== undefined
          ? [...previous.oneOf, cloneSchema(incoming)]
          : [cloneSchema(previous), cloneSchema(incoming)];
        properties[key] = {
          oneOf,
          ...(previous.description !== undefined || incoming.description !== undefined
            ? { description: joinedDescription(previous.description, incoming.description, candidate.providerId) }
            : {}),
        };
      }
      owners.push(candidate.providerId);
      providersByProperty.set(key, owners);
    }
  }
  properties[PUBLIC_ROUTER_SELECTOR] = {
    type: "string",
    enum: candidates.map((candidate) => candidate.providerId),
    description: "显式指定 provider；省略时按 projectDir（缺省为会话工作目录）的工程事实自动选择。",
  };
  const required = candidates
    .map((candidate) => new Set(candidate.definition.parameters.required ?? []))
    .reduce((common, current) => new Set([...common].filter((name) => current.has(name))));
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required: [...required].filter((name) => Object.prototype.hasOwnProperty.call(properties, name)),
  };
}

function typeMatches(type: string | undefined, value: unknown): boolean {
  if (type === undefined) return true;
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

function validateAgainstSchema(value: unknown, schema: JsonSchema, path: string, problems: string[]): void {
  if (schema.oneOf !== undefined) {
    const passing = schema.oneOf.filter((branch) => {
      const branchProblems: string[] = [];
      validateAgainstSchema(value, branch, path, branchProblems);
      return branchProblems.length === 0;
    });
    if (passing.length !== 1) problems.push(path + " 不符合该 provider 的参数类型");
    return;
  }
  if (!typeMatches(schema.type, value)) {
    problems.push(path + " 应为 " + String(schema.type ?? "合法类型"));
    return;
  }
  if (schema.const !== undefined && value !== schema.const) problems.push(path + " 必须为 " + JSON.stringify(schema.const));
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number | boolean)) {
    problems.push(path + " 必须为 " + schema.enum.map(String).join("/") + " 之一");
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => validateAgainstSchema(item, schema.items as JsonSchema, path + "[" + String(index) + "]", problems));
  }
  if (schema.type === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(record, required) || record[required] === undefined) {
        problems.push("缺少必填参数 " + (path === "参数" ? "" : path + ".") + required);
      }
    }
    for (const [key, item] of Object.entries(record)) {
      const propertySchema = props[key];
      if (propertySchema === undefined) {
        if (schema.additionalProperties === false) problems.push("不支持的参数 " + (path === "参数" ? "" : path + ".") + key);
        continue;
      }
      if (item !== undefined) validateAgainstSchema(item, propertySchema, (path === "参数" ? "" : path + ".") + key, problems);
    }
  }
}

/** 返回选中候选不能接受的参数问题（空数组表示可以安全转发）。 */
export function validateCandidateArguments(args: Record<string, unknown>, definition: ToolDefinition): string[] {
  const problems: string[] = [];
  validateAgainstSchema(args, definition.parameters, "参数", problems);
  return problems;
}

function addProviderToOutputSchema(schema: JsonSchema, providerId: string): JsonSchema {
  if (schema.oneOf !== undefined) {
    return { oneOf: schema.oneOf.map((branch) => addProviderToOutputSchema(branch, providerId)) };
  }
  if (schema.type === "object" && schema.properties !== undefined) {
    const cloned = cloneSchema(schema);
    cloned.properties = { ...(cloned.properties ?? {}), [PUBLIC_ROUTER_SELECTOR]: { type: "string", const: providerId } };
    cloned.required = [...(cloned.required ?? []), PUBLIC_ROUTER_SELECTOR].filter((name, index, all) => all.indexOf(name) === index);
    return cloned;
  }
  // 已知候选项都是对象；给未来非对象输出保留保守的通用分支，但运行时仍只额外加 provider。
  return { type: "object", additionalProperties: true };
}

async function resolveProjectDir(ctx: DshContext, args: Record<string, unknown>, exec: ToolExec): Promise<string> {
  if (typeof args["projectDir"] === "string" && args["projectDir"].trim() !== "") return resolve(args["projectDir"]);
  const service = typeof ctx.get === "function"
    ? ctx.get<WorkingDirectoryService>("workingDirectory") ?? ctx.workingDirectory
    : ctx.workingDirectory;
  if (service !== undefined && typeof service.ensure === "function") {
    try {
      const directory = await service.ensure(exec.agent, exec.signal);
      if (typeof directory === "string" && directory.trim() !== "") return resolve(directory);
    } catch { /* 与具体工具一致：工作目录服务不可用时退回插件进程 cwd，由其报告实际路径。 */ }
  }
  return process.cwd();
}

export interface PublicToolRouterOptions {
  readonly publicName: string;
  readonly candidates: readonly PublicRouteCandidate[];
  /** 注册过程中逐步填充；调用发生时读取，缺失定义视为该 provider 本轮未成功激活。 */
  readonly getDefinition: (providerId: string, sourceToolName?: string) => ToolDefinition | undefined;
  readonly ctx: DshContext;
}

/** 构造一个共享 firmware_* 工具；返回值附加所选 provider，其余报告字段保持原生实现形状。 */
export function createPublicToolRouter(options: PublicToolRouterOptions): ToolDefinition {
  const { publicName, candidates, getDefinition, ctx } = options;
  const available = (): CandidateWithDefinition[] => candidates.flatMap((candidate) => {
    const definition = getDefinition(candidate.providerId);
    return definition === undefined ? [] : [{ ...candidate, definition }];
  });
  const initial = available();
  if (initial.length < 2) throw new Error("公共工具 " + publicName + " 需要至少两个已声明的候选 provider");
  const parameters = mergePublicParameters(publicName, initial);
  const outputBranches = initial.map((candidate) => addProviderToOutputSchema(candidate.definition.output.schema, candidate.providerId));
  const timeoutValues = initial.map((candidate) => candidate.definition.timeoutMs).filter((value): value is number => typeof value === "number");
  return {
    name: publicName,
    description:
      "跨芯片公共入口。按 projectDir（缺省为当前会话工作目录）的工程事实，自动分派到 " +
      candidates.map((candidate) => candidate.providerId + "（" + candidate.displayName + "）").join("、") +
      "；也可用 provider 显式指定，并传入该 provider 接受的参数。工程线索冲突或没有线索且无法从参数唯一定位时会拒绝而不是猜测。" +
      "返回保留所选 provider 的原生报告字段，并附带 provider。",
    parameters,
    output: {
      schema: outputBranches.length === 1 ? outputBranches[0] as JsonSchema : { oneOf: outputBranches },
      render: (args, value): TextPart[] => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return [{ type: "text", text: String(value) }];
        const record = value as Record<string, unknown>;
        const providerId = record[PUBLIC_ROUTER_SELECTOR];
        const chosen = available().find((candidate) => candidate.providerId === providerId);
        if (chosen !== undefined) {
          const forwarded = { ...args };
          delete forwarded[PUBLIC_ROUTER_SELECTOR];
          return chosen.definition.output.render(forwarded, record);
        }
        return [{ type: "text", text: typeof record["message"] === "string" ? record["message"] : JSON.stringify(value) }];
      },
    },
    ...(timeoutValues.length === 0 ? {} : { timeoutMs: Math.max(...timeoutValues) }),
    isConcurrencySafe: () => available().every((candidate) => candidate.definition.isConcurrencySafe?.() === true),
    execute: async (rawArgs: unknown, exec: ToolExec): Promise<unknown> => {
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
        throw new Error("公共工具 " + publicName + " 的参数必须是对象");
      }
      const args = { ...((rawArgs ?? {}) as Record<string, unknown>) };
      const explicitValue = args[PUBLIC_ROUTER_SELECTOR];
      const current = available();
      const describeAvailable = (): string => current.map((candidate) => candidate.providerId).join("/");
      const fail = (reason: string): never => { throw new Error("公共工具 " + publicName + " 路由失败：" + reason); };
      if (explicitValue !== undefined && (typeof explicitValue !== "string" || explicitValue.trim() === "")) {
        fail("provider 必须是 " + describeAvailable() + " 之一");
      }
      const forwarded = { ...args };
      delete forwarded[PUBLIC_ROUTER_SELECTOR];
      const invoke = async (chosen: CandidateWithDefinition): Promise<unknown> => {
        const value = await chosen.definition.execute(forwarded, exec);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          return { ...(value as Record<string, unknown>), [PUBLIC_ROUTER_SELECTOR]: chosen.providerId };
        }
        return value;
      };
      if (explicitValue !== undefined) {
        const chosen = current.find((candidate) => candidate.providerId === explicitValue);
        if (chosen === undefined) fail("provider=" + explicitValue + " 当前不可用；可用：" + describeAvailable());
        const problems = validateCandidateArguments(forwarded, chosen!.definition);
        if (problems.length > 0) fail("provider=" + chosen!.providerId + " 不接受这些参数：" + problems.join("；"));
        return invoke(chosen!);
      }

      const projectDir = await resolveProjectDir(ctx, args, exec);
      const matches: Array<{ candidate: CandidateWithDefinition; confidence: number }> = [];
      const detectionErrors: string[] = [];
      await Promise.all(current.map(async (candidate) => {
        try {
          const match = await candidate.provider.detectProject(projectDir, { signal: exec.signal });
          if (match !== null) matches.push({ candidate, confidence: match.confidence });
        } catch (error) {
          detectionErrors.push(candidate.providerId + "：" + (error instanceof Error ? error.message : String(error)));
        }
      }));
      if (exec.signal.aborted) fail("调用已取消");
      if (detectionErrors.length > 0) fail("工程识别不完整（" + detectionErrors.join("；") + "）；请显式传 provider");
      matches.sort((a, b) => b.confidence - a.confidence || a.candidate.providerId.localeCompare(b.candidate.providerId));
      if (matches.length > 0) {
        const top = matches[0] as { candidate: CandidateWithDefinition; confidence: number };
        if (matches.length > 1 && Math.abs((matches[1] as { confidence: number }).confidence - top.confidence) < 1e-9) {
          fail("工程同时匹配多个 provider（" + matches.map((match) => match.candidate.providerId + "@" + match.confidence).join("、") + "），请显式传 provider");
        }
        const problems = validateCandidateArguments(forwarded, top.candidate.definition);
        if (problems.length > 0) {
          fail("工程识别为 " + top.candidate.providerId + "，但参数不兼容：" + problems.join("；") + "。如确有跨工程意图请用 provider 显式指定");
        }
        return invoke(top.candidate);
      }

      // 没有工程线索时，参数形状本身可以证明调用者需要哪家（例如 ESP32 的 port:"COM6"）。
      const compatible = current.filter((candidate) => validateCandidateArguments(forwarded, candidate.definition).length === 0);
      if (compatible.length === 1) return invoke(compatible[0] as CandidateWithDefinition);
      if (compatible.length > 1) return invoke(compatible[0] as CandidateWithDefinition); // 稳定回退到首个声明者（内置即 STM32），保持旧公共名无工程体检的用法。
      const detail = current.map((candidate) => candidate.providerId + "：" + validateCandidateArguments(forwarded, candidate.definition).join("；")).join(" | ");
      return fail("未检测到受支持的工程，参数也不符合任何候选（" + detail + "）；请指定 projectDir 或 provider");
    },
  };
}
