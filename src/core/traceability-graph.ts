export type TraceabilityNodeKind = 'requirement' | 'acceptance-criterion' | 'strategy-requirement' | 'invariant' | 'objective' | 'test-case' | 'task' | 'execution' | 'evidence' | 'source-test';
export type TraceabilityCoverageState = 'defined' | 'owned' | 'implemented' | 'executed' | 'passed' | 'failed' | 'blocked' | 'waived';
export type TraceabilityEdgeKind = 'requires' | 'acceptance-criterion' | 'strategy-requirement' | 'invariant' | 'objective' | 'test-case' | 'owns' | 'implements' | 'reviews' | 'validates' | 'evidence' | 'source-test';

export interface TraceabilityNode { readonly id: string; readonly kind: TraceabilityNodeKind; readonly coverageState: TraceabilityCoverageState; readonly path?: string; readonly taskUid?: string }
export interface TraceabilityEdge { readonly from: string; readonly to: string; readonly kind: TraceabilityEdgeKind; readonly ref?: string }
export interface TraceabilityCoverage { readonly nodeId: string; readonly state: TraceabilityCoverageState; readonly ownerTaskUid?: string }
export interface TraceabilityFinding { readonly code: string; readonly severity: 'blocking'; readonly nodeIds?: readonly string[]; readonly message: string; readonly path?: string }

export const TRACEABILITY_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-traceability/v1' as const;
export const COMPLETENESS_SCHEMA = 'https://schemas.handschuh.dev/sdlc/cli-work-item-completeness/v1' as const;

export interface TraceabilityGraph { readonly schema: typeof TRACEABILITY_SCHEMA; readonly workItemId: string; readonly sourceRevision: string; readonly valid: boolean; readonly nodes: readonly TraceabilityNode[]; readonly edges: readonly TraceabilityEdge[]; readonly coverage: readonly TraceabilityCoverage[]; readonly findings: readonly TraceabilityFinding[] }
export interface CompletenessReport { readonly schema: typeof COMPLETENESS_SCHEMA; readonly workItemId: string; readonly sourceRevision: string; readonly complete: boolean; readonly states: readonly { readonly nodeId: string; readonly kind: TraceabilityNodeKind; readonly state: TraceabilityCoverageState; readonly owners?: readonly string[] }[]; readonly findings: readonly TraceabilityFinding[] }

export function traceabilityNodeId(kind: TraceabilityNodeKind, id: string): string { return `${kind}:${id}`; }
export function compareTraceabilityNodes(left: TraceabilityNode, right: TraceabilityNode): number { return left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id); }
export function compareTraceabilityEdges(left: TraceabilityEdge, right: TraceabilityEdge): number { return left.from.localeCompare(right.from) || left.to.localeCompare(right.to) || left.kind.localeCompare(right.kind) || (left.ref ?? '').localeCompare(right.ref ?? ''); }
export function sortTraceabilityGraph(graph: TraceabilityGraph): TraceabilityGraph {
  return {
    ...graph,
    nodes: [...graph.nodes].sort(compareTraceabilityNodes),
    edges: [...graph.edges].sort(compareTraceabilityEdges),
    coverage: [...graph.coverage].sort((left, right) => left.nodeId.localeCompare(right.nodeId) || left.state.localeCompare(right.state) || (left.ownerTaskUid ?? '').localeCompare(right.ownerTaskUid ?? '')),
    findings: [...graph.findings].sort((left, right) => left.code.localeCompare(right.code) || (left.path ?? '').localeCompare(right.path ?? '') || left.message.localeCompare(right.message)),
  };
}