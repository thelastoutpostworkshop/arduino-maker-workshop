import { createHash } from 'node:crypto';
import type { FirmwareTestRequest, ProjectInspection } from './contracts';
import type { FirmwareTestResult } from './firmwareTests';

interface Baseline {
    build: string;
    completedAt: string;
    results: { status: string; metrics: Map<string, number> }[];
}

/** Only retain numeric metrics from completed runs. The key includes the ordered tests and arguments. */
export class FirmwareTestHistory {
    private readonly runs = new Map<string, { latest: Baseline; previous?: Baseline }>();

    public clear() { this.runs.clear(); }

    public compare(target: ProjectInspection, request: FirmwareTestRequest, run: FirmwareTestResult) {
        if (!request.tests.length || !run.complete || run.status === 'canceled' || !request.build ||
            (run.error && run.error.code !== 'FIRMWARE_TEST_FAILED') ||
            run.firmware !== request.firmware || run.build !== request.build ||
            run.results.length !== request.tests.length || run.results.some((test, i) => test.name !== request.tests[i].name)) {
            return;
        }
        const key = createHash('sha256').update(JSON.stringify([
            target.sketchPath, target.resolvedProfile, target.fqbn, run.port, run.baudRate, request.firmware,
            request.tests.map(test => [test.name, Object.entries(test.params ?? {}).sort(([a], [b]) => a.localeCompare(b))]),
        ])).digest('hex');
        const old = this.runs.get(key);
        const previous = old?.latest.build === request.build ? old.previous : old?.latest;
        const latest: Baseline = {
            build: request.build, completedAt: run.completedAt,
            results: run.results.map(test => ({
                status: test.status,
                metrics: new Map(Object.entries(test.metrics).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
            })),
        };
        this.runs.delete(key);
        this.runs.set(key, { latest, previous });
        if (this.runs.size > 16) { this.runs.delete(this.runs.keys().next().value!); }
        if (!previous) { return; }
        return {
            previousBuild: previous.build, previousCompletedAt: previous.completedAt,
            tests: latest.results.map((test, index) => {
                const before = previous.results[index];
                const changes = [];
                for (const [metric, current] of test.metrics) {
                    const prior = before.metrics.get(metric);
                    if (prior !== undefined && Number.isFinite(current - prior)) {
                        changes.push({ metric, previous: prior, current, delta: current - prior });
                    }
                }
                return { name: request.tests[index].name, previousStatus: before.status, status: test.status, changes };
            }),
        };
    }
}
