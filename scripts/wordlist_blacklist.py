"""Words that must never become aliases, because they carry visual/stylistic meaning that could
leak into image/video prompts (or collide with Flow UI vocabulary). Deterministic, plain data."""

COLORS = """red orange yellow green blue purple violet pink brown black white gray grey golden silver
crimson scarlet azure cyan magenta indigo teal amber ivory beige tan maroon navy olive coral
lavender turquoise bronze copper pastel neon vivid tint shade hue tone""".split()

CAMERA_LIGHT_MOTION = """camera shot angle lens zoom pan tilt dolly track crane drone focus blur
bokeh exposure aperture lighting light lamp glow shadow silhouette contrast bright dark dim
sunrise sunset dawn dusk morning evening night noon twilight golden hour backlit rim flare
wide close macro tele portrait landscape panorama pov aerial orbit sweep push pull handheld
slow fast speed motion slowmo timelapse loop cut fade dissolve transition""".split()

STYLE_MEDIUM = """cinematic photo photograph photorealistic realistic render sketch drawing painting
paint illustration anime cartoon comic noir vintage retro grain film pixel vector gradient texture
pattern minimal surreal abstract baroque gothic modern classic futuristic cyberpunk steampunk
fantasy style genre mood theme vibe aesthetic palette composition frame canvas poster cover""".split()

EMOTION_QUALITY = """happy sad angry fear joy love hate anger grief calm peace serene dramatic epic
beauty beautiful ugly cute scary horror romantic tension wonder awe delight sorrow""".split()

FLOW_UI = """image images video videos clip clips scene scenes project projects model models ratio
duration prompt prompts media asset assets upload download generate character characters tool tools
agent agents extend edit frame frames output outputs quality credit credits flow veo imagen banana
nano omni lite fast timeline layer layers""".split()

COMMON_SUBJECTS_ABSTRACT_BUT_VISUAL = """space universe future past nature world life death time
age era moment scene setting background foreground horizon distance depth height width size shape
form figure shadow reflection motion movement energy power force magic spirit soul dream vision
sight view look scale proportion balance harmony rhythm""".split()

UNSAFE_OR_NOISY = """sex sexy porn nude naked rape kill murder drug drugs slave nazi racist abuse
suicide terror bomb weapon gun blood gore""".split()

TIME_WORDS = """monday tuesday wednesday thursday friday saturday sunday january february march april
june july august september october november december today tomorrow yesterday tonight weekend""".split()

SENSITIVE = """religion religious faith holiness atheism marriage dating incest evil vice sin heresy
politics political election vote party regime tyranny anarchy fascism bigotry racism sexism libel
slander perjury paranoia delusion mania frenzy mayhem havoc strife discord damn okay funny""".split()

BLACKLIST = set(
    COLORS + CAMERA_LIGHT_MOTION + STYLE_MEDIUM + EMOTION_QUALITY + FLOW_UI
    + COMMON_SUBJECTS_ABSTRACT_BUT_VISUAL + UNSAFE_OR_NOISY + TIME_WORDS + SENSITIVE
)

# --- Curated from a manual read-through of the candidate list (reproducible data, not logic) ---
STORY_MOOD_ATMOSPHERE = """narrative storyline scenario plot drama tale saga legend myth mythology fable fairytale
fairyland dreamland fiction epilogue prologue preface foreword parable allegory melodrama thriller
spectacle animation imagery icon audio viewing showcase haiku poetry stanza simile metaphor
tempo cadence rhythm silence stillness serenity majesty solitude mystique mystery enigma
ambiance ambience atmosphere nirvana wonder whimsy panache glitz glossy luster vista wisp stardust
tempest specter menagerie hamlet aurora autumn solstice equinox climate humidity heating midnight
midsummer midwinter bedtime mealtime playtime wartime meantime weeknight fortnight""".split()

BODY_MEDICAL_SEXUAL = """virginity sexuality virility menopause ovulation obesity dementia urology dysplasia epidural
oncology pathology radiology excretion secretion impotence puberty polygamy monogamy womanhood manhood
manliness maternity paternity midwifery addiction asphyxia toxicity morbidity mortality lethality
famine atrocity extortion treachery pillage plunder ransom ferocity cowardice vulgarity obscenity
profanity blasphemy expletive innuendo nightmare hellfire purgatory afterlife sorcery alchemy astrology
horoscope seance prophecy biohazard anatomy biology botany genetics genome genotype hygiene nutrition
neurology audiology cardiology calorie digestion ingestion hydration gestation ethnology zoology
sleaze gluttony lunacy idiocy sedation morale""".split()

RELIGION_POLITICS_ETHNIC = """islam passover ramadan sabbath easter trinity sainthood piety godliness covenant sanctity
theology seminary noel yuletide halloween sect cult yiddish arabic nordic neolithic oceanic ethnicity
democracy republic monarchy autocracy ideology secession regency kingship dynasty dominion judiciary
ministry tribunal populace citizenry civics socialism""".split()

GREETING_SLANG_ARCHAIC = """howdy hello goodbye farewell aloha shucks ahem oomph razzle malarkey hogwash humbug baloney
blah thou wont wherefore sooth twain mister gimmick zinger smidge zillion toke dibs frat indie
hype jiffy shindig whopper howler catty ditto yardage""".split()

TACTILE_PHYSICAL_NESS = """hotness coldness hardness softness heaviness thickness thinness fatness blackness dryness
roughness sharpness stiffness toughness fullness flatness freshness loudness quietness tiredness
weariness laziness lateness newness hardiness wetness smoothness tightness slowness swiftness
deepening heaps boatload handful""".split()

CURATED = set(
    STORY_MOOD_ATMOSPHERE + BODY_MEDICAL_SEXUAL + RELIGION_POLITICS_ETHNIC
    + GREETING_SLANG_ARCHAIC + TACTILE_PHYSICAL_NESS
)
BLACKLIST |= CURATED
