/**
 * Resolves when the first promise succeeds. Sets signal.cancelled = true on win
 * so other racers can stop retrying.
 */
function firstSuccess(promises, { signal } = {}) {
    return new Promise((resolve, reject) => {
        if (!promises.length) {
            reject(new Error('No cart race paths configured'));
            return;
        }

        let failures = 0;
        const errors = [];

        for (const promise of promises) {
            Promise.resolve(promise)
                .then((result) => {
                    if (signal) signal.cancelled = true;
                    resolve(result);
                })
                .catch((error) => {
                    errors.push(error);
                    failures += 1;
                    if (failures === promises.length) {
                        reject(new Error(errors.map(e => e.message).join(' | ')));
                    }
                });
        }
    });
}

module.exports = { firstSuccess };
