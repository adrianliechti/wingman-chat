// Blank lines separate rendered blocks. Double braces mark the exact expected highlights.
export const letter = `Here's a resignation email you can adapt:

Subject: Resignation – Christian [Last Name]

Dear [Boss's Name],

I am writing to formally resign from my position as [Job Title] at [Company Name]. After serving my notice period of [number] months, my last working day will be [date].

I'm grateful for the opportunities I've had here and for your support during my time on the team. I've learned a lot, and I value the experience.

Over the coming weeks I'll do everything I can to make the handover smooth. That includes wrapping up current projects, documenting my work and helping train whoever takes over my responsibilities. Please let me know how I can best support the transition.

Thank you again for everything. I wish you and the team continued success.

Kind regards,
Christian [Last Name]
[Phone number]`;

export const filledLetter = `Here's the email with your details filled in:

Subject: Resignation – Christian {{Rutzer}}

Dear {{Adrian Keller}},

I am writing to formally resign from my position as {{Operations Manager}} at {{Alpine Press}}. After serving my notice period of {{three}} months, my last working day will be {{31 March 2027}}.

I'm grateful for the opportunities I've had here and for your support during my time on the team. I've learned a lot, and I value the experience.

Over the coming weeks I'll do everything I can to make the handover smooth. That includes wrapping up current projects, documenting my work and helping train whoever takes over my responsibilities. Please let me know how I can best support the transition.

Thank you again for everything. I wish you and the team continued success.

Kind regards,
Christian {{Rutzer}}
+{{41 44 555 01 23}}`;

export const details =
  "My boss is Adrian Keller and my last name is Rutzer. I work as Operations Manager at Alpine Press. Three months, ending 31 March 2027. Add +41 44 555 01 23.";

export const article = `The sound of a city before sunrise

At half past four each morning, the bakery on the corner turns on its lights. The first tram is still in the depot. Across the street, a porter wheels three crates of pears through the side door of the market.

For six weeks our reporters followed the people who work these hours. They recorded conversations in kitchens, loading bays and the tiny office above the railway station. The resulting collection contains nearly forty hours of sound.

Visitors can listen to the recordings at the old post office. Headphones are available at the desk, and a printed transcript accompanies each recording. The exhibition opens on Saturday and runs until the end of September.

Admission is free. Groups of more than ten people should reserve a place in advance.`;

export const reflowedArticle = `The sound of a city before sunrise

At half past four each morning, the bakery on the corner turns on its lights. Across the street, a porter wheels {{four}} crates of pears through the side door of the market.

The first tram is still in the depot. For {{eight}} weeks our reporters followed the people who work these hours.

They recorded conversations in kitchens, loading bays and the tiny office above the railway station. The resulting collection contains nearly forty hours of sound. The exhibition opens on {{Sunday}} and runs until the end of {{October}}.

Visitors can listen to the recordings at the old post office. Headphones are available at the desk, and a printed transcript accompanies each recording. Admission is free. Groups of more than {{twelve}} people should reserve a place in advance.`;

export const unmark = (text: string) => text.replaceAll(/\{\{(.+?)\}\}/g, "$1");

export const timeOff = `Here's a draft you can send:

Subject: Day off on Thursday, 24 December

Hi [Boss's name],

Could I take Thursday, 24 December off? If anything urgent needs doing that day, I'll get it finished beforehand or arrange cover.

Please let me know if that works.

Thanks,
Christian

Shorter version for chat or Teams:

Hi [Name], could I take Thursday, 24 December off? I'll make sure everything's covered before then. Thanks!`;

export const timeOffRequest = "my boss is called adrian. also ask for the 31. december";

export const twoDaysOff = `Subject: {{Days}} off on 24 {{and 31}} December

Hi {{Adrian}},

Could I take Thursday, 24 December {{and Thursday, 31 December}} off? {{Before each day, I'll finish}} anything urgent or arrange cover.

Please let me know if that works.

Thanks,
Christian

Shorter version for chat or Teams:

Hi {{Adrian}}, could I take 24 {{and 31}} December off? I'll make sure everything's covered before {{both days}}. Thanks!`;
