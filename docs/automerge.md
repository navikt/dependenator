# Automerge

Prøv først lesemodus. Denne kommandoen oppretter bare en manuell workflow for forhåndsvisning. Den krever verken appnøkkel eller gh-aw.

```sh
node ../dependenator/bin/dependenator.mjs init --profile off --automerge preview
```

Har du allerede installert Dependenator, bruk `sync --automerge preview`. Kjør **Dependenator automerge** i Actions på standardbranchen. Oppsummeringen viser aktuelle kandidater. Loggen viser hvorfor andre PR-er ble utelatt. Jobben kaller den SHA-pinnede actionen direkte med lesetilgang. Dermed ber den aldri om rettighetene til en jobb som godkjenner PR-er. Forhåndsvisningen godkjenner ingenting og kan kjøres hele døgnet.

## Hva kan gå til køen?

En PR må komme fra Dependabot i samme repo, ha én verifisert commit fra Dependabot og fortsatt ha samme head. Siste aktivitet på branchen må bekrefte at Dependabot satte den. Alle oppdateringer i en gruppe må være patch, minor eller støttede Actions-pinner som flyttes til en ny commit. En flyttet pinne kan inneholde store endringer.

Uten `update-type` kan én npm-patch likevel kvalifisere. Den må bare endre en eksakt, stabil versjon i `devDependencies` i én `package.json`, for eksempel 7.3.7 til 7.3.8. Dependenator sammenligner filene på den signerte commiten og forelderen med metadataene. Gruppeendringer, låsfilendringer, versjonsintervaller, versjoner før 1.0 og uklarheter faller utenfor dette unntaket. Alle krav til CI og godkjenning gjelder fortsatt.

Majoroppdateringer, øvrige oppdateringer med manglende metadata, endringer av Dependenator eller eSyfos workflow-repo, genererte workflow-lockfiler og ekstra commits krever gjennomgang. Utkast, konflikter, negative reviews og uavklarte eller feilede sjekker stopper automerge. Minst én påkrevd sjekk må ha bestått. Et manuelt eller planlagt Actions-resultat teller ikke som påkrevd PR-sjekk. Andre påkrevde sjekker kan være nøytrale eller hoppet over. GitHub må håndheve sjekker som ennå mangler. PR-er med GitHubs egen auto-merge aktivert avvises. Samme commit legges ikke tilbake i køen etter at den er tatt ut.

Krever et aktivt regelsett godkjenning fra kodeeier og GitHub viser en utestående forespørsel til kodeeier, venter Dependenator før appen godkjenner. Det gjelder også i forhåndsvisningen. En frivillig forespørsel fra en CODEOWNERS-fil alene stopper ikke køen. GitHub håndhever fortsatt øvrige krav, inkludert klassisk grenbeskyttelse.

## Velg én måte å godkjenne på

| `--automerge` | Hva får teamet? | Hva må teamet sette opp? |
| --- | --- | --- |
| `off` | Ingen automerge. Standard ved installasjon. | Ingenting |
| `preview` | Manuell forhåndsvisning i Actions | Ingen app |
| `enabled` | Automerge med teamets app | Egen nøkkel i beskyttet miljø |
| `central` | Sentral automerge for godkjente pilotrepoer | Tilgang til [fellestjenesten](github-app.md) og beskyttet miljø uten appnøkkel |

Begge aktive valg krever merge-kø, påkrevde sjekker og beskyttelse som beskrevet i punkt 1 nedenfor. Hvis dere har fått tilgang til sentral automerge, følg [pilotguiden](github-app.md). Modus velges i en PR. Ingen variabel i GitHub kan bytte mellom appene.

## Bruk teamets app

1. Krev merge-kø og minst én påkrevd CI-sjekk på standardbranchen. Sjekken må kjøre på både `pull_request` og `merge_group`. Sørg for at tester på køen ikke deployer. Slå på tilbaketrekking av gamle godkjenninger ved ny push. Fjern eventuell annen automatisk merge for samme PR-er.
2. Bruk en GitHub App med **Contents** og **Pull requests** satt til read/write og uten bypass. Gi den bare tilgang til valgte repoer innenfor samme tillitsgrense. En eier av privatnøkkelen har i praksis tilgang til alle installasjonene. Del aldri nøkkelen på tvers av team.
3. Opprett miljøet `dependenator-automerge` og tillat bare standardbranchen under deployment branches. Verifiser begrensningen før du legger inn nøkkelen. Legg `DEPENDENATOR_APP_CLIENT_ID` og `DEPENDENATOR_APP_SLUG` som miljøvariabler og `DEPENDENATOR_APP_PRIVATE_KEY` som miljøhemmelighet. Slug er navnet før `[bot]`. Bruk en egen miljøhemmelighet. Unngå en hemmelighet med samme navn på repo- eller organisasjonsnivå. [GitHub krever at kalleren sender miljøhemmeligheten ved navn](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows). Den genererte workflowen gjør dette.
4. Kjør `node ../dependenator/bin/dependenator.mjs sync --automerge enabled`. Gjennomgå diffen. Aktiv modus vurderer alle kandidater fra første planlagte kjøring. Velg et tidspunkt med én egnet oppdatering i forhåndsvisningen og kontroller køen før overgang. Bekreft at riktig app godkjenner riktig commit, at køen kjører påkrevd CI og at en manglende sjekk blokkerer merge. En kjøring uten kandidater tester ingen appnøkkel.

Automerge godkjenner og ber om køplass bare kl. 07–16 norsk tid på hverdager, unntatt 1. mai, 17. mai og 24. desember til og med 1. januar. Dette gjelder også manuell start. Køen kan fullføre senere. Før godkjenning gjentas kontrollene, og køplassen bindes til kontrollert SHA. En omkjøring av en gammel jobb gir ingen godkjenning. Start en ny kjøring. Det finnes ingen direkte merge som reserve. Jobben med appnøkkel kjører aldri PR-kode.

En oppdatering kan fortsatt inneholde en feil som testene overser. GitHub kan ikke binde en køforespørsel til en bestemt basebranch. Dersom en tidligere godkjenning ikke kan trekkes tilbake, må repoets ansvarlige følge opp manuelt.

[Navs Security Playbook](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md) anbefaler [AppSecs automerge](https://github.com/navikt/automerge-dependabot). Behold den gjerne hvis dagens regler avviser alle PR-er med rettelser fra andre enn Dependabot. Velg én løsning som kan godkjenne.
