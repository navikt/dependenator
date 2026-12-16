# Sentral automerge for Nav

**Status** · Forberedt for pilot. Ingen repoer har tilgang som standard. Eierskap, app, drift og pilot må avklares med GitHub-forvalterne og AppSec før bruk.

Teamet velger sentral automerge i en PR. En egen tjeneste på Nais kontrollerer kandidatene, godkjenner og ber om køplass. Teamets workflow får aldri appnøkkelen eller et GitHub-token fra tjenesten. Vurdering, kommentarer og validering går som før i teamets repo.

## For teamet

1. Start med [lesemodus](automerge.md). Kontroller at merge-køen håndhever påkrevde tester ved både `pull_request` og `merge_group`, at en ny push fjerner godkjenninger og at køen ikke deployer.
2. Be driftsansvarlig om tilgang for `navikt/<repo>`. Oppgi standardgren og Dependenator-versjon. Opprett miljøet `dependenator-automerge` uten appnøkkel og begrens det til standardgrenen.
3. Når tilgangen er bekreftet, stans eventuell gammel automerge. Kontroller ventende jobber, godkjenninger og køplass. Fjern eventuell lokal nøkkel fra miljøet. Kjør fra apprepoet med samme utgitte versjon som repoet bruker.

   ```sh
   node ../dependenator/bin/dependenator.mjs sync --automerge central
   node ../dependenator/bin/dependenator.mjs check
   ```

4. Kontroller diffen i en PR. Se etter én jobb som kaller `automerge-app.yaml` med full SHA og bare `id-token: write`. Kjør på én egnet PR i åpningstiden. Ved feil, kontroller Actions, reviews og køplass før neste kjøring. For å gå tilbake, deaktiver workflowen, be om fjerning av tilgangen og bruk `sync --automerge preview`.

## For driftsansvarlig

### App og tilgang

Avklar om Nav allerede tilbyr en egnet tjeneste. Ved egen drift, følg [Navs GitHub-veiledning](https://github.com/navikt/security-playbook/blob/main/docs/08-sikker-utvikling/github.md#hvordan-opprette-github-app) med `#github-support` og [AppSecs råd](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md#automatisk-merge-av-dependabot-pr-er). Avtal hvem som eier drift, tilgang, endringer og hendelser.

- Bruk én privat app eid av `navikt`. Installer kun på godkjente repoer med **Only select repositories**, uten bypass, webhook eller organisasjonstilganger. Bruk gjerne [logoen](assets/dependenator.png).
- Gi **Actions**, **Checks** og **Commit statuses** lesetilgang og **Contents** og **Pull requests** lese- og skrivetilgang. GitHub gir også Metadata read. Tjenesten avviser utvidede rettigheter. Ved avslag på en workflow-oppdatering, følg opp manuelt.
- En [appnøkkel gjelder alle appens installasjoner](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app). En ekstra nøkkel isolerer ingen team. Før eventuell gjenbruk av en teamapp, kartlegg alle brukere og avhengigheter til botnavnet, flytt dem, tilbakekall gamle nøkler og la utstedte token utløpe. Bekreft ny eksklusiv nøkkelkontroll før appen får tilgang til flere repoer.

### Konfigurasjon og utrulling

Registrer produktrepoet for bygg og deploy i `team-esyfo`. Avklar ingressen `https://dependenator-automerge.nav.no/v1/automerge` og kontroller direkte HTTPS uten omdirigering. Beskytt `deploy-automerge` i produktrepoet med krav om godkjenning og begrensning til beskyttet `main`. Begrens skrivetilgang til tjenesten og hemmeligheten.

Opprett [Nais-hemmeligheten](https://doc.nais.io/services/secrets/how-to/console/index.html) `dependenator-automerge` i `prod-gcp` med følgende verdier.

| Felt | Verdi |
| --- | --- |
| `DEPENDENATOR_APP_ID` | Numerisk app-ID |
| `DEPENDENATOR_APP_SLUG` | Navnet før `[bot]` |
| `DEPENDENATOR_BOT_ID` | Numerisk ID fra `gh api 'users/APP-SLUG%5Bbot%5D' --jq .id` |
| `DEPENDENATOR_APP_PRIVATE_KEY` | Full PEM med linjeskift. Hold nøkkelen unna chat, bygg, logger og kommandolinjer. |
| `DEPENDENATOR_POLICY` | Kontrollert JSON fra kommandoen under. Standard er [tom liste](../service/policy.json). |

Kjør fra produktrepoet. Kommandoen leser GitHub og foreslår en komplett liste uten å endre tilganger.

```sh
node bin/tilgang.mjs navikt/eksempel
```

Hvert forslag erstatter hele listen. Ta med alle godkjente repoer i samme kommando. Bekreft navn, ID og standardgren. Lister fra den tidligere piloten med flere roller avvises. Utrullet SHA er automatisk tillatt. Før oppgradering, legg til eldre godkjente utgivelser som fortsatt er i bruk som ekstra argumenter (`vX.Y.Z`). Fjern dem etter migrering.

Kjør [Deploy Dependenator til Nais](../.github/workflows/deploy.yaml) manuelt når siste uforanderlige utgivelse peker på siste `main`. Verifiser digest, oppstart og konfigurasjon etter deploy eller endring av hemmeligheten. En vanlig utgivelse ruller ikke ut tjenesten.

### Kontroll og stans

Tjenesten sjekker [OIDC-identiteten](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows), aktiv jobb, tilgangsliste og installasjon. Den oppretter et kortlevd installasjonstoken for ett repo og tilbakekaller det etter bruk. Ved omstart av den ene replikaen forsvinner sperren mot gjenbruk i minnet. Kontrollene av aktiv jobb og GitHubs regler gjelder fortsatt.

Test ett repo først. Bekreft at en grønn patch kan gå i kø, at manglende sjekker stopper godkjenning og at en avvist køplass utløser tilbaketrekking av review. Test også ny commit, workflow-oppdatering og avslag for repo uten tilgang. Følg API-kvoten. Bruk repo-ID og kjørings-ID i loggene ved feilsøking.

Ved stans, deaktiver workflowen og fjern repoet fra installasjonen og tilgangslisten. Kontroller aktive jobber, reviews og kø. Ved mulig lekkasje, suspender installasjonen, tilbakekall nøkkelen og følg opp alle berørte repoer. Ved planlagt rotasjon, legg ny nøkkel i Nais, verifiser ny instans og fjern den gamle nøkkelen hos GitHub.
