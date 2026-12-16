# Automerge

Prøv først lesemodus. Denne kommandoen oppretter bare en manuell workflow for forhåndsvisning. Den krever verken appnøkkel eller gh-aw.

```sh
node ../dependenator/bin/dependenator.mjs init --profile off --automerge preview
```

Har du allerede installert Dependenator, bruk `sync --automerge preview`. Kjør **Dependenator automerge** i Actions på standardbranchen. Oppsummeringen viser aktuelle kandidater. Loggen viser hvorfor andre PR-er ble utelatt. Forhåndsvisningen godkjenner ingenting og kan kjøres hele døgnet.

## Hva kan gå til køen?

En PR må komme fra Dependabot i samme repo, ha én verifisert commit fra Dependabot og fortsatt ha samme head. Siste aktivitet på branchen må bekrefte at Dependabot satte den. Alle oppdateringer i en gruppe må være patch, minor eller støttede Actions-pinner som flyttes til en ny commit. En flyttet pinne kan inneholde store endringer.

Majoroppdateringer, manglende metadata, endringer av Dependenator eller eSyfos workflow-repo, genererte workflow-lockfiler og ekstra commits krever gjennomgang. Utkast, konflikter, negative reviews og uavklarte eller feilede sjekker stopper automerge. Minst én påkrevd sjekk må ha bestått. Et manuelt eller planlagt Actions-resultat teller ikke som påkrevd PR-sjekk. Andre påkrevde sjekker kan være nøytrale eller hoppet over. GitHub må håndheve sjekker som ennå mangler. PR-er med GitHubs egen auto-merge aktivert avvises. Samme commit legges ikke tilbake i køen etter at den er tatt ut.

## Slå på godkjenning

Team med [sentral tilgang](github-app.md) følger punkt 1 og 4. Bruk miljøet `dependenator-automerge` begrenset til standardbranchen og la det være uten appnøkkel. Driftsansvarlig må aktivere automerge separat for repoet. Den sentrale tjenesten fordeler åpne oppdateringer i grupper på inntil tre per kjøring. Andre team kan fortsette med sin egen app og følge alle fire punkter.

1. Krev merge-kø og minst én påkrevd CI-sjekk på standardbranchen. Sjekken må kjøre på både `pull_request` og `merge_group`. Sørg for at tester på køen ikke deployer. Slå på tilbaketrekking av gamle godkjenninger ved ny push. Fjern eventuell annen automatisk merge for samme PR-er.
2. Bruk en GitHub App med **Contents** og **Pull requests** satt til read/write og uten bypass. Gi den bare tilgang til valgte repoer innenfor samme tillitsgrense. En eier av privatnøkkelen har i praksis tilgang til alle installasjonene. Del aldri nøkkelen på tvers av team.
3. Opprett miljøet `dependenator-automerge` og tillat bare standardbranchen under deployment branches. Verifiser begrensningen før du legger inn nøkkelen. Legg `DEPENDENATOR_APP_CLIENT_ID` og `DEPENDENATOR_APP_SLUG` som miljøvariabler og `DEPENDENATOR_APP_PRIVATE_KEY` som miljøhemmelighet. Slug er navnet før `[bot]`. [GitHub krever at kalleren sender miljøhemmeligheten ved navn](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows). Den genererte workflowen gjør dette.
4. Kjør `node ../dependenator/bin/dependenator.mjs sync --automerge enabled`. Gjennomgå diffen. Test først på én oppdatering og kontroller at en manglende påkrevd sjekk blokkerer køen.

Automerge godkjenner og ber om køplass bare kl. 07–16 norsk tid på hverdager, unntatt 1. mai, 17. mai og 24. desember til og med 1. januar. Dette gjelder også manuell start. Køen kan fullføre senere. Før godkjenning gjentas kontrollene, og køplassen bindes til kontrollert SHA. En omkjøring av en gammel jobb gir ingen godkjenning. Start en ny kjøring. Det finnes ingen direkte merge som reserve. Jobben med appnøkkel kjører aldri PR-kode.

En oppdatering kan fortsatt inneholde en feil som testene overser. GitHub kan ikke binde en køforespørsel til en bestemt basebranch. Dersom en tidligere godkjenning ikke kan trekkes tilbake, må repoets ansvarlige følge opp manuelt.

[Navs Security Playbook](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md) anbefaler [AppSecs automerge](https://github.com/navikt/automerge-dependabot). Behold den gjerne hvis dagens regler avviser alle PR-er med rettelser fra andre enn Dependabot. Velg én løsning som kan godkjenne.
