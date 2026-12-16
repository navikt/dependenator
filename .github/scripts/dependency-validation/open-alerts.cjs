// GitHub cannot list PR alerts when no analysis has been uploaded for the PR.
// The caller has already compared the local head and base reports in that case.
async function checkOpenAlerts(response, native) {
  if (response.status === 404 && native === 'absent') {
    const error = await response.json();
    if (error.status === '404' && error.message === 'no analysis found') {
      return 'GitHub har ingen analyse for PR-en. Lokal CodeQL-sammenligning er bestått.';
    }
  }
  if (response.status !== 200) {
    throw new Error(`Kunne ikke lese åpne CodeQL-varsler for PR-en (HTTP ${response.status}).`);
  }
  const alerts = await response.json();
  if (!Array.isArray(alerts)) throw new Error('Uventet svar fra CodeQL.');
  if (alerts.length > 0) throw new Error('Det finnes åpne CodeQL-varsler på PR-en.');
  return 'GitHub rapporterer ingen åpne CodeQL-varsler på PR-en.';
}

async function main() {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN, NUMBER } = process.env;
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/code-scanning/alerts?pr=${NUMBER}&state=open&per_page=1`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json' },
    redirect: 'error',
  });
  console.log(await checkOpenAlerts(response, process.argv[2]));
}

if (require.main === module) {
  main().catch(error => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { checkOpenAlerts };
