// Held-out evaluation data. Each row is [original, annotated revision, optional prompt].
// Separate paragraphs with blank lines. «...» bounds one expected highlight.
export const cases = {
  prose: [
    [
      "On the first Sunday of every month, volunteers repair old bicycles in the yard behind the library.",
      "On the «last» Sunday of every month, volunteers repair old bicycles in the «courtyard» behind the library.",
    ],
    [
      "Once the payment clears we can release the cargo to the freight company.",
      "Once the payment clears we can «immediately» release the cargo to the freight company.",
    ],
    [
      "There are several ways to reduce the glare on your screen without moving the desk.",
      "There are «three» ways to reduce the glare on your screen without moving the desk.",
    ],
    [
      "When the bell rings, wait for the last passenger before closing the doors.",
      "When the bell rings, wait for the last passenger «to step off» before closing the doors.",
    ],
    [
      "Every copy of the original score was lost in the fire except the one in Prague.",
      "Every copy of the original score was lost in the fire except the one in «Kraków».",
    ],
    [
      "In May the river rose by nine centimetres. By June it was back to normal.",
      "In May the river rose by «eleven» centimetres. By «July» it was back to normal.",
    ],
    ["The children built a bridge across the brook.", "«Yesterday» the children built a bridge across the brook."],
    [
      "The deadline for submitting a question is noon.",
      "The deadline for submitting a question is noon «on Wednesday».",
    ],
  ],
  languages: [
    [
      "L'équipe est arrivée hier soir à la gare de Lyon pour prendre le dernier train.",
      "L'équipe est arrivée «ce matin» à la gare de Lyon pour prendre le «premier» train.",
    ],
    [
      "Das kleine Theater am Fluss bleibt während der Sommerferien geschlossen.",
      "Das kleine Theater am Fluss bleibt während der «Herbstferien» geschlossen.",
    ],
    [
      "La profesora envió los ejercicios a todos los alumnos.",
      "La profesora envió «las soluciones» a todos los alumnos.",
    ],
    ["Приходите завтра в офис на встречу с нашей командой.", "Приходите «сегодня» в офис на встречу с нашей командой."],
    ["我们今天上午去北京参观博物馆。", "我们今天上午去«上海»参观博物馆。"],
    ["来週は京都で友達に会います。", "来週は«東京»で友達に会います。"],
    ["سوف نلتقي في المكتبة بعد انتهاء الدرس", "سوف نلتقي في «الحديقة» بعد انتهاء الدرس"],
    ["Διαβάζω ένα βιβλίο κάθε βράδυ πριν κοιμηθώ.", "Διαβάζω ένα «περιοδικό» κάθε βράδυ πριν κοιμηθώ."],
  ],
  technical: [
    ["if (stock < minimum) reorder();", "if (stock «<=» minimum) reorder();"],
    ["const area = width * height;", "const area = width «+» height;"],
    ["return valid && available;", "return valid «||» available;"],
    ["const count = files.filter(isPublic).length;", "const count = files.filter(«isDraft»).length;"],
    [
      "SELECT title FROM books WHERE year = 1980 ORDER BY title",
      "SELECT title FROM books WHERE year = «1985» ORDER BY title",
    ],
    [
      "let port = 8000;\nlet timeout = 30;\nlet verbose = false;",
      "let port = «9000»;\nlet timeout = 30;\nlet verbose = «true»;",
    ],
    [
      "The fallback server listens on port 8100 and accepts at most 20 connections.",
      "The fallback server listens on port «8200» and accepts at most «35» connections.",
    ],
    [
      "const subtotal = units * rate;\nreturn subtotal + shipping;",
      "const subtotal = units * rate;\nreturn subtotal «- discount»;",
    ],
  ],
  short: [
    ["In progress", "«Complete»", "Set the task to Complete"],
    ["Open", "«Closed»", "Mark this closed"],
    ["Seasonal menu", "«Autumn» menu", "Rename it Autumn menu"],
    ["No refunds", "«Partial» refunds", "Allow partial refunds"],
    ["Bonjour Pierre", "Bonjour «Léa»"],
    ["Draft", "«Published»", "Published"],
    [
      "Intake\n\nPlease bring a paper copy of the application with your signature on the last page.",
      "«Registration»\n\nPlease bring a paper copy of the application with your signature on the last page.",
    ],
    [
      "The last bus leaves the harbour at ten past seven.\n\nCheers",
      "The last bus leaves the harbour at ten past seven.\n\n«Many thanks»",
    ],
  ],
  unrelated: [
    ["A bicycle", "A cathedral"],
    ["An apple", "An orchestra"],
    ["The roads are icy today.", "The dishes are clean now."],
    ["My favourite colour is blue.", "My favourite book is Dune."],
    ["Seven minutes", "Seven continents"],
    [
      "Welcome back!\n\nAre you ready to begin learning to play the cello?\n\nSee you soon",
      "Welcome back!\n\nPlease upload a receipt and enter your account number to continue.\n\nSee you soon",
    ],
    [
      "Instructions for installing a wireless router.\n\nDisconnect the old unit from the wall socket.",
      "I can help with your travel itinerary.\n\nHow long are you planning to stay?",
    ],
    ["", "An outline of the project", "Write an outline of the project"],
  ],
  formatting: [
    ["Lunch will be served at noon in the lobby.", "Lunch will be served at noon, in the lobby!"],
    ["We’ll send the invoice as soon as possible.", "We'll send the invoice as soon as possible."],
    ["Café au lait is on the menu.", "Café au lait is on the menu."],
    [
      "The hall is empty. The lights are off. The last visitor has already gone.",
      "The hall is empty.\n\nThe lights are off.\n\nThe last visitor has already gone.",
    ],
    [
      "Film starts at dusk.\n\nBring a warm coat.\n\nTickets are available at the gate.",
      "Film starts at dusk. Bring a warm coat. Tickets are available at the gate.",
    ],
    ["We offer free delivery on orders over fifty euros.", "We offer delivery on orders over fifty euros."],
    [
      "Press the red button to start the motor.\n\nThe display shows the speed.\n\nTo stop, release the button.",
      "Press the red button to start the motor.\n\nTo stop, release the button.",
    ],
    ["Sign in\n\nBrowse the catalogue\n\nReserve a book", "Reserve a book\n\nSign in\n\nBrowse the catalogue"],
  ],
  structure: [
    [
      "The crew arrives at the studio before dawn.\n\nEveryone meets in the courtyard for breakfast.",
      "The crew arrives at the studio before dawn.\n\n«Wardrobe opens at six».\n\nEveryone meets in the courtyard for breakfast.",
    ],
    [
      "The dogs were asleep beside the fire. The radio played softly in the kitchen. Nobody answered the telephone.",
      "Nobody answered the telephone. The dogs were asleep beside the fire. The radio played softly in the «hall».",
    ],
    [
      "Before the race, each rider must collect a number. The course crosses five bridges. On the way back, stay on the left.",
      "Before the race, each rider must collect a number.\n\nThe course crosses «seven» bridges. On the way back, stay on the left.",
    ],
    [
      "Page proofs are ready.\n\nReaders should flag missing captions by tomorrow.",
      "Page proofs are ready. Readers should flag missing captions by «tonight».",
    ],
    [
      "Workshop A\n\nMake a clay bowl using a wooden mould.\n\nWorkshop B\n\nMake a clay bowl using a wooden mould.",
      "Workshop A\n\nMake a clay bowl using a «metal» mould.\n\nWorkshop B\n\nMake a clay bowl using a wooden mould.",
    ],
    [
      "Here are some ideas.\n\nThe ferry goes to the island twice a week.\n\nTickets cost thirty francs.",
      "The ferry goes to the island «three times» a week.\n\nTickets cost «forty» francs.",
    ],
    [
      "Each swimmer receives a coloured wristband at the entrance.\n\nThe lockers are down the corridor.\n\nReturn the band when you leave the pool.",
      "Each swimmer receives a coloured wristband at the entrance.\n\n«Store your belongings in a waterproof bag».\n\nReturn the band when you leave the pool.",
    ],
    [
      "Packing list\n\nWool socks\n\nSpare batteries\n\nWater bottle",
      "Packing list\n\nWater bottle\n\n«Cotton» socks\n\nSpare batteries",
    ],
  ],
  correspondence: [
    [
      "Hello [organiser],\n\nCan we reserve the small room for the reading group next month?\n\nAll the best,\nMira",
      "Hello «Jonas»,\n\nCan we reserve the «large» room for the reading group next month?\n\nAll the best,\nMira",
      "Jonas is the organiser. Ask for the large room.",
    ],
    [
      "Re: Venue booking\n\nGood afternoon,\n\nPlease confirm the deposit by the end of the week. We will release the room if we do not hear from you.\n\nEvents team",
      "Re: Venue booking\n\n«Welcome»,\n\nPlease confirm the deposit by the end of the week. We will release the room if we do not hear from you.\n\nEvents team",
    ],
    [
      "The lab is open from eight to four on weekdays. The reception desk is staffed until three.",
      "The lab is open from eight to «six» on weekdays. The reception desk is staffed until «five».",
    ],
    [
      "Dear Inspector,\n\nThe lift at 18 Green Lane has been out of order for two weeks. Several residents have no alternative way to reach the third floor.\n\nPlease contact me to arrange access.\n\nSalma",
      "Dear Inspector,\n\nThe lift at «28» Green Lane has been out of order for «four» weeks. Several residents have no alternative way to reach the third floor.\n\nPlease contact «the caretaker» to arrange access.\n\nSalma",
    ],
    [
      "Confirmation for [guest name]\n\nYour reservation includes breakfast and access to the swimming pool. The desk closes at 20:00. Please collect the key before then.",
      "Confirmation for «Max Braun»\n\nYour reservation includes breakfast and access to the swimming pool. The desk closes at «21»:00. Please collect the key before then.",
      "Guest is Max Braun. Desk closes at 21.",
    ],
    [
      "Hi Taylor,\n\nThe results are in. We can offer a second interview on the ninth. Please bring two references and a photo ID.\n\nBest wishes",
      "Hi Taylor,\n\nThe results are in. We can offer a «final» interview on the «tenth». Please bring «three» references and a photo ID.\n\nBest wishes",
    ],
    ["", "She «drives» to town every week.", "Correct the grammar:\n\nShe drive to town every week."],
    ["", "Leave the «green» folder on my desk.", "Change “Leave the blue folder on my desk” to use green instead."],
  ],
};
