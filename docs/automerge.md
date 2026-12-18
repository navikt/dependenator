[Dependenator](../README.md) / Automerge

# Automatisk fletting

Automerge kan godkjenne en urørt oppdatering fra Dependabot og be GitHub om køplass. GitHub håndhever grenreglene og kjører påkrevde tester på køens commit. Rettelser fra Dependenator trenger menneskelig gjennomgang.

| Modus | Hva skjer? |
| --- | --- |
| `off` | Ingen generert jobb for automerge. Standard. |
| `preview` | Manuell forhåndsvisning med lesetilgang. |
| `enabled` | Teamets GitHub App godkjenner og ber om køplass. Krever et beskyttet miljø med appnøkkel. |
| `central` | En egen tjeneste godkjenner og ber om køplass. Krever [avtalt pilot](github-app.md) og beskyttet miljø uten nøkkel. |

## Prøv lesemodus

Lesemodus bruker ingen modellkreditter, godkjenner ingen PR-er og kan kjøres hele døgnet. **En annen aktiv arbeidsflyt kan fortsatt godkjenne.** Kontroller også separate jobber i `.github/workflows/` og GitHubs egen auto-merge.

Har dere Dependenator fra før, kjør fra apprepoet med [samme versjon](migrering.md#endre-oppsettet) som dere bruker i dag.

```sh
node ../dependenator/bin/dependenator.mjs sync --automerge preview
```

Vil dere **bare prøve automerge** i et nytt repo, [hent verktøyet](../README.md#1-hent-verktøyet) og bruk denne kommandoen i stedet. Dere kan hoppe over gh-aw. Profilen `off` slår av vurderinger.

```sh
node ../dependenator/bin/dependenator.mjs init --profile off --automerge preview
```

Kjør `node ../dependenator/bin/dependenator.mjs check`. [Unnta den genererte filen fra Dependabot](oppsett.md#unnta-genererte-filer) og få oppsettet gjennomgått i en PR. Etter fletting, velg **Actions → Dependenator automerge → Run workflow** på standardgrenen. Se aktuelle kandidater i oppsummeringen og årsakene til avslag i loggen.

## Hvilke PR-er kan gå i køen?

Alle disse vilkårene må være oppfylt.

- **Avsender og commit.** PR-en kommer fra Dependabot i samme repo og går mot standardgrenen. Den har én verifisert Dependabot-commit. Siste push må kunne knyttes til Dependabot.
- **Oppdatering.** Alle endringer i gruppen er patch, minor eller støttede bytter av commit-SHA for GitHub Actions. Majoroppdateringer, endringer i Dependenator eller `teamesyfo-github-actions-workflows` og genererte låsfiler for arbeidsflyter krever gjennomgang.
- **pnpm.** Når en oppdatering i en `package.json` treffer en overstyring i `pnpm-workspace.yaml`, går PR-en til vurdering selv om CI er grønn. Endringer i selve overstyringsfilen krever også gjennomgang.
- **Sjekker.** Minst én påkrevd sjekk har bestått på riktig commit. Manuelle og planlagte Actions-kjøringer teller ikke som påkrevd PR-sjekk. Andre påkrevde sjekker kan være nøytrale eller hoppet over. GitHub må håndheve krav til sjekker som ennå ikke har rapportert.
- **Status.** PR-en er klar for gjennomgang, uten konflikt, avvisende review, uavklarte eller feilede sjekker. GitHubs egen auto-merge er av.

### Når metadata mangler

Uten `update-type` kan én npm-patch fortsatt kvalifisere. Bare én eksakt, stabil versjon i `devDependencies` i én `package.json` kan endres, for eksempel `7.3.7` til `7.3.8`. Dependenator sammenligner den signerte commiten og forelderen med metadataene. Grupper, endret låsfil, versjonsintervaller og versjoner før 1.0 faller utenfor unntaket.

En ny SHA for en action kan inneholde store endringer. Vurder [risikoen i leverandørkjeden](sikkerhet.md) før aktivering. Bruk `cooldown` i Dependabot der det passer. Automerge kontrollerer ikke pakkealder.

## Bruk teamets app

### 1. Sikre køen

Krev merge-kø, ny godkjenning etter hver push og minst én påkrevd CI-sjekk på standardgrenen. La samme sjekk kjøre på både `pull_request` og `merge_group`. Test at en manglende sjekk blokkerer fletting, og at en kjøring i køen aldri deployer. Stans andre jobber som kan godkjenne de samme PR-ene. Fjern den gamle automerge-filen fra arbeidskopien før du kjører `sync --automerge enabled`. Verktøyet kan stoppe selv om jobben er deaktivert i Actions.

### 2. Begrens appen og nøkkelen

Bruk en GitHub App med lese- og skrivetilgang til **Contents** og **Pull requests**, uten unntak fra grenreglene. Velg kun repoer teamet har ansvar for. Den som har privatnøkkelen, kan få tilgang til alle appens installasjoner.

Opprett miljøet `dependenator-automerge`. Under **Deployment branches and tags** tillater dere kun standardgrenen. Bekreft begrensningen før dere legger inn nøkkelen.

- `DEPENDENATOR_APP_CLIENT_ID` er en variabel med appens Client ID.
- `DEPENDENATOR_APP_SLUG` er en variabel med botnavnet før `[bot]`.
- `DEPENDENATOR_APP_PRIVATE_KEY` er en hemmelighet med appens private nøkkel i PEM-format.

Legg nøkkelen bare i det beskyttede miljøet. Unngå hemmeligheter med samme navn på repo- eller organisasjonsnivå. Den genererte arbeidsflyten [oppgir navnet på hemmeligheten](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows). Den aktive jobben henter nøkkelen fra miljøet og kjører aldri PR-kode. Jobbens `GITHUB_TOKEN` har skrivetilgang til PR-er for å trekke tilbake utdaterte godkjenninger.

### 3. Aktiver og kontroller første fletting

```sh
node ../dependenator/bin/dependenator.mjs sync --automerge enabled &&
  node ../dependenator/bin/dependenator.mjs check
```

Kontroller diffen før fletting. Første planlagte kjøring kan behandle alle kandidater. Velg gjerne et tidspunkt med én egnet PR. Kontroller at riktig app godkjenner siste SHA, at PR-en kommer i køen, at påkrevd CI består på `merge_group` og at GitHub faktisk fletter PR-en. En tom kandidatliste tester ingen nøkkel.

## Når en PR blir stående

Automerge [kjører hver halvtime](tidsplan.md) og kan godkjenne og be om køplass fra kl. 07.00 til før 16.00 norsk tid på hverdager, unntatt 1. mai, 17. mai og 24. desember til og med 1. januar. Dette gjelder også ved manuell start. Køen kan fullføre senere.

| Det du ser | Neste steg |
| --- | --- |
| Grønn jobb uten godkjenning | Sjekk modus, tidspunkt og begrunnelse i loggen. Start en ny kjøring ved behov. En omkjøring av en tidligere jobb gir ingen godkjenning. |
| Venter på kodeeier | Et aktivt regelsett krever kodeeier og GitHub viser en utestående forespørsel. Be riktig eier gjennomgå PR-en. En frivillig forespørsel alene stopper ikke automerge. |
| Ny commit | Vent på CI. Dependenator kontrollerer SHA igjen før godkjenning og ber om køplass for akkurat den commiten. |
| Godkjent, men ingen køplass | Sjekk grenreglene, køhistorikken og om godkjenningen står igjen. Fjern feilaktige godkjenninger. En commit som har falt ut av køen legges ikke automatisk tilbake. |
| PR-en står i kø | Se etter påkrevde sjekker på køens commit. Kontroller særlig at CI lytter på `merge_group`. |

**Ved stans** må dere deaktivere alle aktive jobber for automerge og kontrollere kø og godkjenninger. Følg [rutinen ved avvik](../SECURITY.md). Bruk `sync --automerge preview` i en PR for å beholde bare forhåndsvisningen i det genererte oppsettet.

[Navs Security Playbook](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md) anbefaler [AppSecs automerge](https://github.com/navikt/automerge-dependabot). Hvis dere bruker den, kan dere beholde `off` i Dependenator. Kontroller at eksisterende regler avviser PR-er med rettelser fra andre enn Dependabot.
