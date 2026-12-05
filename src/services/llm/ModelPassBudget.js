/**
 * A subordinate, cancellable model pass inside an existing request deadline.
 * Divide remaining time across currently routable passes; if a pass finishes
 * early the next one inherits the unused time. The caller owns the full
 * deadline and must await a cancelled transport before trying the next model.
 */
export function startModelPassBudget(requestSignal, deadline, laterModelCount) {
    if (!Number.isFinite(deadline) || laterModelCount < 1) return null

    const remaining = deadline - performance.now()
    const controller = new AbortController()
    const signal = requestSignal ? AbortSignal.any([requestSignal, controller.signal]) : controller.signal
    const timeout = () => controller.abort(new DOMException('Model pass timed out', 'TimeoutError'))
    if (remaining <= 0) {
        timeout()
        return { signal, expired: () => true, dispose() {} }
    }
    const timer = setTimeout(timeout, Math.max(1, Math.floor(remaining / (laterModelCount + 1))))
    return { signal, expired: () => controller.signal.aborted, dispose: () => clearTimeout(timer) }
}
