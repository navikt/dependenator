# Oppgrader eller bytt fra eSyfo

## Oppgrader Dependenator

Hent og kontroller den nye versjonen av `navikt/dependenator` i en egen arbeidskopi. Fra appen kan du oppdatere alle referanser til den versjonen i én PR.

```sh
ref=$(git -C ../dependenator rev-parse HEAD)
node ../dependenator/bin/dependenator.mjs plan --ref "$ref"
node ../dependenator/bin/dependenator.mjs sync --ref "$ref"
node ../dependenator/bin/dependenator.mjs check
```

Ved nye action-pinner må du kontrollere dem før du bruker `sync --ref "$ref" --approve`. Uten ny `--ref` beholder `sync` eksisterende pinne. Kjør fra samme versjon av verktøyet som du vil ta i bruk.

`.github/dependenator.json` er kilden til oppsettet. Verktøyet kompilerer i en midlertidig mappe. Hver generert fil har en kontrollsum i `.github/aw/dependenator.lock.json`. Hvis noen endrer en slik fil for hånd, stopper oppgraderingen. Sjekksummer avslører utilsiktet avvik. Krev uavhengig review av både genererte filer og kontrollsummer. Behold lokale tilpasninger i konfigurasjonen og sammenlign med siste gjennomgåtte versjon før du regenererer. `.github/aw/actions-lock.json` kan være delt med andre workflows. Ikke slett den.

## Bytt fra teamesyfo-github-actions-workflows

1. Oppdater først den gamle automerge-kalleren til en versjon som beskytter begge workflow-repoene. Vent til pågående vurderinger og valideringer er ferdige. Noter åpne utkast med etiketten `copilot-fix`.
2. Kjør `plan`. Sammenlign forslagene med eksisterende profil, Java, Gradle-katalog, byggekommandoer, nettverk og lokale testinstrukser. Kontroller at gamle mergejobber avviser alle PR-er med agentendringer.
3. I én lokal endring erstatter du `dependabot-copilot-fix.md`, `dependabot-copilot-fix.lock.yml` og den gamle `dependency-validation.yaml` under `.github/workflows/`. Ta vare på lokale tilpasninger først. Verktøyet overskriver ingen av disse. Følg [hurtigstarten](../README.md). Sett eventuelt `--allow-nais` ved installasjon. Ta med genererte filer og nødvendige endringer i Dependabot-oppsettet i samme PR.
4. Eksisterende automerge kan beholdes med `copilot-review: false`. Hvis du vil erstatte den, start [lesemodus](automerge.md). Fjern den gamle kalleren før du aktiverer ny automerge. To jobber skal aldri kunne godkjenne samme PR.
5. Etter merge bruker du `/dependenator` for hvert tidligere utkast som fortsatt trenger behandling. Les gamle rettelser først. Den nye workflowen har egen identitet, etikett og egne kommentarmarkører. Den kan ikke fullføre gamle valideringer eller automatisk hente tilbake en gammel rettelse.

For å gå tilbake, deaktiver nye kjøringer, vent til aktive jobber er avsluttet og tilbakefør installasjons-PR-en. Se gjennom allerede endrede PR-er og gjenstående godkjenninger separat.


## Avinstaller

Deaktiver workflowene og avbryt ventende jobber. Kontroller køplass, appgodkjenninger og åpne utkast. Fjern filene som er oppført i `.github/aw/dependenator.lock.json`, selve filoversikten og `.github/dependenator.json` i én PR. Behold delte gh-aw-filer og andre workflows. Rydd egne unntak i Dependabot. Fjern tilgang for GitHub App og slett det dedikerte miljøet hvis ingen andre bruker det.
