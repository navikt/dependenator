# Felles GitHub App

<img src="assets/dependenator.png" width="80" align="right" alt="">

Dependenator publiserer én kommentar med eget navn og ikon på hver vurderte Dependabot-PR. Den samler vurderingen, anbefalingen, resultatet fra hver kontroll og lenker til begge kjøringer. Appen oppdaterer kommentaren ved ny validering eller vurdering. Godkjenning og merge-kø er en separat tjeneste. Ingen av dem gir appnøkler eller installasjonstokener til teamets workflows.

## For teamet

1. Be driftsansvarlig om tilgang for `navikt/<repo>`. Be om kommentarer først. Automerge krever en egen beslutning.
2. Følg [hurtigstarten](../README.md#kom-i-gang) eller [oppgrader](migrering.md#oppgrader-dependenator) til en utgivelse driftsansvarlig har aktivert. Få installasjons-PR-en gjennomgått og merget.
3. Skriv `/dependenator` på en Dependabot-PR. Når valideringen er ferdig, kontroller at én kommentar viser hele vurderingen og valideringen for riktig commit. Profilene `manual` og `off` har ingen separat validering og bruker ikke kommentarappen.

Teamet trenger verken ny kommandosyntaks, klient-ID eller privatnøkkel. Uten tilkobling fortsetter vanlig vurdering som før. For [automerge](automerge.md), begynn med `preview`. Etter egen verifisering av merge-kø og påkrevde sjekker kan dere aktivere `enabled`.

## For driftsansvarlig

Start med ett pilotrepo. Avklar tjenesteeierskap, apprettigheter, domener og utrulling med GitHub-administrator, Nais og AppSec. Alt er avslått med [tom tilgangsliste](../service/policy.json).

### 1. Opprett appene

[Registrer](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) private, organisasjonseide apper i `navikt`. Bruk ledige navn og [ikonet](assets/dependenator.png). Bruk repoets URL som hjemmeside. Ingen webhook, brukerpålogging eller organisasjonstilganger trengs. Metadata er lesbar som standard.

| Rolle | Foreslått navn | Repository permissions | Nais-hemmelighet |
| --- | --- | --- | --- |
| `comments` | Dependenator | Actions og Pull requests read, Issues write | `dependenator-comments` |
| `automerge` | Dependenator Merge | Actions, Checks og Commit statuses read, Contents og Pull requests write | `dependenator-automerge` |

Installer på **Only select repositories**. Velg bare godkjente repoer for hver app. Ingen bypass. Tjenesten avviser installasjoner på alle repoer, feil rettigheter og feil organisasjon. Kontroller at en eventuell privat app er synlig med riktig navn og ikon i pilotrepoet. Bruk faktisk app-ID, slug og numerisk bot-ID.

```sh
gh api 'users/APP-SLUG%5Bbot%5D' --jq '{login,id}'
```

### 2. Koble til ett repo

Lag én [hemmelighet i Nais Console](https://doc.nais.io/services/secrets/how-to/console/index.html) per aktiv rolle i `team-esyfo` på `prod-gcp`. Legg bare til verdiene under. Bruk hver apps egen nøkkel. Behandle PEM direkte i godkjent hemmelighetslager. Hold den unna logger, chat, kommandolinjer og GitHub Actions.

- `DEPENDENATOR_APP_ID` er numerisk GitHub App-ID.
- `DEPENDENATOR_APP_SLUG` er navnet før `[bot]`.
- `DEPENDENATOR_BOT_ID` er ID-en fra oppslaget over.
- `DEPENDENATOR_APP_PRIVATE_KEY` er den fullstendige PEM-nøkkelen med linjeskift.
- `DEPENDENATOR_POLICY` er én JSON-linje fra kommandoen under. Uten denne verdien brukes repoets tomme standardliste.

Fra Dependenator-repoet, erstatt `navikt/eksempel` med piloten. Verktøyet leser GitHub-metadata og skriver et forslag til standard ut. Det endrer ingen tilganger.

```sh
node bin/tilgang.mjs comments navikt/eksempel
```

Hver liste **erstatter hele listen for rollen**. Ta med alle tilknyttede repoer, og bare gjennomgåtte utgivelser. SHA-en som er deployet, er automatisk tillatt. Ved oppgradering, legg inn alle eldre versjoner som fortsatt er i bruk **før** ny deploy. Kontroller repo-ID, standardgren og versjoner i forslaget. Fjern utdaterte versjoner når alle team er oppgradert.

```sh
node bin/tilgang.mjs comments navikt/eksempel navikt/annet-repo v0.1.1
```

Bruk `automerge` i stedet for `comments` for den andre tjenesten. Hver rolle skal ha sin egen liste. Oppbevar lister med interne reponavn i Nais. Ved endringer, verifiser at tjenesten har startet med ny liste.

### 3. Deploy og aktiver

1. Registrer produktrepoet for bygg og deploy i `team-esyfo`. Bekreft at `dependenator.nav.no` og eventuelt `dependenator-automerge.nav.no` kan brukes. Adressene er låst i tjenesten, klienten og [Nais-oppsettet](../service/nais/). Kontroller at ingressen støtter direkte HTTPS-kall fra GitHub uten omdirigering.
2. Begrens GitHub-miljøene `deploy-comments` og `deploy-automerge` til beskyttet `main` i produktrepoet. Begrens hvem som kan deploye og endre Nais-hemmeligheter. En vanlig release utruller ingen tjeneste.
3. Vent på en uforanderlig utgivelse som inneholder tjenesten og som peker på siste `main`. Kjør [Deploy Dependenator til Nais](../.github/workflows/deploy.yaml) for `comments`. Verifiser oppstart og image-digest. Aktiver automerge separat etter piloten.
4. Sett [Actions-variabelen](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables#creating-configuration-variables-for-an-organization) `DEPENDENATOR_COMMENTS` til `<app-ID>:<bot-ID>:<slug>` for de utvalgte repoene, for eksempel `12345:67890:dependenator`. Bruk verdiene fra kommentarappen. Variabelen er offentlig identitetsinformasjon. Den gir ingen tilgang alene. Den må være tom eller utelatt i lokal modus. Bytt fra en eventuell tidligere verdi `true` før oppstart.
5. For sentral automerge, krev [kø og påkrevde sjekker](automerge.md). Begrens miljøet `dependenator-automerge` i konsumentrepoet til standardbranchen. Fjern eventuell gammel lokal appnøkkel ved overgang. Bruk `DEPENDENATOR_AUTOMERGE=true` kun for separat godkjente repoer. Tom variabel velger eksisterende lokal app ved `enabled`. `preview` og `off` kan aldri kalle godkjenningsappen.

### 4. Bekreft piloten

- Kjør `/dependenator` og kontroller en nattlig vurdering. Bekreft én kommentar fra appen med riktig commit, full vurdering, kontroller og lenker. Gjenta på samme PR og bekreft at kommentar-ID er uendret. Kontroller også at en eldre kjøring ikke kan overskrive en nyere vurdering eller endre utkaststatus. Tidligere kommentarer fra Actions beholdes. Bruk `/dependenator` for å starte en ny samlet vurdering av en eldre PR.
- Kontroller en mislykket validering. Den skal aldri rapporteres som klar for review. En avvist vurdering eller feil i publisering gir ingen reservekommentar. Kontroller Actions, og kjør feilede publiseringsjobber på nytt. Hvis vurderingsfilen er utløpt eller mangler, start en ny vurdering med `/dependenator`.
- Test automerge i lesemodus, deretter med en isolert pilot. Kontroller at appen kan legge en grønn patch i køen, at manglende sjekk stopper merge og at en godkjenning trekkes tilbake ved avvist køplass. Sjekk reglene for tilbaketrekking av reviews. Kontroller at køen kjører CI og at en ny commit fjerner godkjenning.
- Følg API-kvoten for installasjonen før utvidelse. Det er én aktiv replika per rolle. Samtidige forespørsler til samme repo og mer enn ti aktive repoer gir kø. Klienten prøver kort på nytt bare ved eksplisitt avvisning før behandling. Ved tidsavbrudd, verifiser status i GitHub før en ny kjøring.

### Drift og stans

Jobbene identifiserer seg med [GitHub OIDC](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows) mot faste adresser. Tjenesten kontrollerer signatur, mottaker, repo-ID, kallende og delt arbeidsflyt, versjon og aktiv jobb. Bare kommentarjobben sender en rensket vurderingsfil. Appen bekrefter filens SHA-256 hos GitHub og leser resultatene fra GitHub Actions på nytt. Et [installasjonstoken](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) avgrenses til ett repo og tilbakekalles etter bruk. Sperren mot gjenbruk ligger i minnet. Etter omstart gjelder fortsatt kontroll av aktiv jobb, kommentarens versjon og GitHubs regler.

Ved feil, søk etter repo-ID og kjørings-ID i tjenestens logger. Kontroller jobb, utrullet versjon, tilgangsliste og appinstallasjon. Ved usikker automerge, kontroller alltid eksisterende godkjenninger og køplass.

Ved stans, deaktiver automerge-workflowen først og fjern repoet fra appens installasjon og tilgangsliste. Kontroller aktive kjøringer, reviews og kø. Fjern så tilhørende Actions-variabel. Ved mistanke om nøkkellekkasje, suspender installasjonen og tilbakekall nøkkelen. Ved planlagt rotasjon, legg ny nøkkel i Nais, verifiser ny instans og fjern den gamle nøkkelen hos GitHub.
