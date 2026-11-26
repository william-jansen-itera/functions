const { app } = require('@azure/functions');
const { sql, withSqlConnection, getRequiredApplicationIdentifier } = require('../lib/sql');
const { generateTreeNodesFromDescription } = require('../lib/treePopulateGeneration');
const { claimJob, renewJob, finishJob, releaseJob, markFailed } = require('../lib/treePopulateJob');

app.storageQueue('treePopulateWorker', {
  queueName: 'tree-populate-jobs',
  handler: async (message, context) => {
    const startedAt = Date.now();
    const jobId = String(message?.jobId ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
      throw new Error('Invalid populate job message.');
    }

    const prefix = `Populate job ${jobId}:`;
    const elapsed = () => `${Date.now() - startedAt} ms`;
    const job = await claimJob(jobId);
    if (!job) {
      context.log(`${prefix} not claimable (already finished or missing); skipping.`);
      return;
    }
    context.log(`${prefix} claimed after ${elapsed()} (dequeueCount=${context.triggerMetadata?.dequeueCount ?? '?'}, `
      + `descriptionChars=${String(job.description ?? '').length}).`);
    const logger = {
      log: (message) => context.log(`${prefix} ${message}`),
      warn: (message) => context.warn(`${prefix} ${message}`),
    };

    const controller = new AbortController();
    const { signal } = controller;
    const timeoutError = new Error('Tree population exceeded the 9-minute time limit. Please try again with a smaller tree description.');
    let deadline;
    const timedOut = new Promise((_, reject) => {
      deadline = setTimeout(() => {
        context.warn(`${prefix} deadline reached after ${elapsed()}; aborting.`);
        controller.abort(timeoutError);
        reject(timeoutError);
      }, Math.max(0, 9 * 60_000 - (Date.now() - startedAt)));
    });
    const heartbeat = setInterval(() => {
      if (signal.aborted) return;
      renewJob(jobId, job.attemptToken).catch((error) => context.error('Populate lease renewal failed.', error));
    }, 60_000);

    try {
      const nodes = await Promise.race([
        generateTreeNodesFromDescription({ name: job.name, description: job.description },
          () => renewJob(jobId, job.attemptToken), signal, logger),
        timedOut,
      ]);
      signal.throwIfAborted();
      context.log(`${prefix} generation finished after ${elapsed()}; inserting nodes.`);
      const insertStartedAt = Date.now();
      const total = await finishJob(jobId, job.attemptToken, nodes, signal);
      context.log(`${prefix} inserted ${total} nodes in ${Date.now() - insertStartedAt} ms; total ${elapsed()}.`);
    } catch (error) {
      context.error(`${prefix} failed after ${elapsed()}.`, error);
      if (signal.aborted) {
        await markFailed(jobId, job.attemptToken, timeoutError.message);
        return;
      }
      if (Number(context.triggerMetadata?.dequeueCount ?? 1) >= 5) {
        await markFailed(jobId, job.attemptToken, 'Tree population failed after multiple attempts.');
      } else {
        await releaseJob(jobId, job.attemptToken);
      }
      throw error;
    } finally {
      clearTimeout(deadline);
      clearInterval(heartbeat);
    }
  },
});

app.timer('treePopulateRecovery', {
  schedule: '0 0 16 * * *',
  handler: async (_timer, context) => {
    const result = await withSqlConnection(async () => new sql.Request()
      .input('application_identifier', sql.NVarChar(100), getRequiredApplicationIdentifier())
      .query(`
        UPDATE job SET status = 'failed', failure_summary = 'Tree population stopped before completion.',
          finished_at = SYSUTCDATETIME(), lease_until = NULL, updated_at = SYSUTCDATETIME()
        FROM dbo.tree_jobs job
        INNER JOIN dbo.application_instance ai ON ai.id = job.application_instance_id
        WHERE ai.app_identifier = @application_identifier AND job.job_type = 'populate'
          AND ((job.status = 'queued' AND job.updated_at < DATEADD(hour, -2, SYSUTCDATETIME()))
            OR (job.status = 'running' AND job.lease_until < DATEADD(minute, -15, SYSUTCDATETIME())));
      `));
    context.log(`Reconciled ${result.rowsAffected[0]} stale Populate jobs.`);
  },
});