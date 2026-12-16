FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe

WORKDIR /app
COPY actions/automerge/automerge.js ./actions/automerge/
COPY actions/dependency-validation-report/report.js ./actions/dependency-validation-report/
COPY service/*.mjs service/policy.json ./service/

ENV NODE_ENV=production
EXPOSE 8080
USER 65532:65532
CMD ["service/server.mjs"]
