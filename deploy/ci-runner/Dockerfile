# The runner image of this stack (docker-compose.yml, AKK-557): the studio-ci
# runner image (built by ~/ci-runner/stack in the same Colima VM) plus the fork
# guard, root-owned and 0555, outside _work: the job's checkout cannot change it.
# A job that already runs can (sudo, privileged dind); see the runbook's
# "Trust model".
# Baked in, not bind-mounted: the Colima VM mounts no Mac directory (AKK-555 D2).
# Classic-builder compatible (the CI Mac has no buildx): no COPY --chmod.
FROM studio-ci-runner:latest
USER root
COPY job-started-hook.sh /opt/runner-hooks/job-started-hook.sh
RUN chown 0:0 /opt/runner-hooks/job-started-hook.sh \
 && chmod 0555 /opt/runner-hooks/job-started-hook.sh
USER runner
