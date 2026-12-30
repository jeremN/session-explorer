// Types for the TypeScript files that import adapt.mjs. The module is plain JavaScript: its exports are untyped.
export declare const AGENT_NAMES: any;
export declare const agentOf: any;
export declare const wasteText: any;
export declare const known: any;
export declare const costText: any;
export declare const ruleNames: any;
export declare const failedRules: any;
export declare const rulesText: any;
export declare const esc: any;
export declare const packLanes: any;
export declare const adapt: (...args: any[]) => { [key: string]: any; llms: any[]; subs: any[]; agentRows: any[] };
export declare const taskRuns: (ev: any[], taskOf: (event: any) => any) => { task: any; from: number; to: number }[];
export declare const ringMilestones: (ev: any[], tasks: any[], max?: number, gap?: number) => number[];
export declare const ringDots: (ev: any[], slots?: number) => { from: number; to: number; kind: string }[];
