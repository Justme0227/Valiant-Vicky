/**
 * triviaQuestions.js
 * The trivia question bank. The FIRST answer in each list is the correct one
 * (the bot shuffles them before showing). To add a question, copy a line.
 */

export const DIFFICULTIES = {
    easy:    { label: 'Easy',    reward: 30,  emoji: '🟢', color: 0x57f287, weight: 35 },
    medium:  { label: 'Medium',  reward: 50,  emoji: '🟡', color: 0xfee75c, weight: 28 },
    hard:    { label: 'Hard',    reward: 80,  emoji: '🟠', color: 0xe67e22, weight: 20 },
    extreme: { label: 'Extreme', reward: 120, emoji: '🔴', color: 0xed4245, weight: 11 },
    demon:   { label: 'Demon',   reward: 200, emoji: '😈', color: 0x8b0000, weight: 6 },
};

export const QUESTIONS = {
    easy: [
        ['What does a dishwasher clean?', ['Dishes', 'Clothes', 'Shoes']],
        ['What does a washing machine clean?', ['Clothes', 'Dishes', 'Windows']],
        ['Which animal says "moo"?', ['Cow', 'Dog', 'Duck']],
        ['What color do you get by mixing blue and yellow?', ['Green', 'Purple', 'Orange']],
        ['How many days are in a week?', ['7', '5', '10']],
        ['Which of these is a fruit?', ['Banana', 'Carrot', 'Potato']],
        ['What do you use to brush your teeth?', ['A toothbrush', 'A hairbrush', 'A spoon']],
        ['Which planet do we live on?', ['Earth', 'Mars', 'Jupiter']],
        ['What do bees make?', ['Honey', 'Milk', 'Bread']],
        ['What is frozen water called?', ['Ice', 'Steam', 'Fog']],
        ['Which season is the coldest?', ['Winter', 'Summer', 'Spring']],
        ['What do you wear on your feet?', ['Shoes', 'Gloves', 'Hats']],
        ['How many legs does a spider have?', ['8', '6', '10']],
        ['Which shape has three sides?', ['Triangle', 'Square', 'Circle']],
        ['What is the opposite of "hot"?', ['Cold', 'Soft', 'Loud']],
        ['Which is the largest animal in the world?', ['Blue whale', 'Elephant', 'Giraffe']],
        ['What gas do humans need to breathe to live?', ['Oxygen', 'Helium', 'Smoke']],
        ['Which meal do people usually eat in the morning?', ['Breakfast', 'Dinner', 'A midnight snack']],
    ],
    medium: [
        ['What is the capital of Australia?', ['Canberra', 'Sydney', 'Melbourne', 'Perth']],
        ['What is the chemical symbol for gold?', ['Au', 'Ag', 'Gd', 'Go']],
        ['How many continents are there?', ['7', '5', '6', '8']],
        ['Who painted the Mona Lisa?', ['Leonardo da Vinci', 'Michelangelo', 'Raphael', 'Pablo Picasso']],
        ['What is the hardest natural substance?', ['Diamond', 'Quartz', 'Steel', 'Granite']],
        ['Which is the largest ocean?', ['Pacific Ocean', 'Atlantic Ocean', 'Indian Ocean', 'Arctic Ocean']],
        ['Which planet is known as the Red Planet?', ['Mars', 'Venus', 'Mercury', 'Saturn']],
        ['How many players does one soccer team have on the pitch?', ['11', '9', '10', '12']],
        ['Which language has the most native speakers?', ['Mandarin Chinese', 'English', 'Spanish', 'Hindi']],
        ['Who wrote "Romeo and Juliet"?', ['William Shakespeare', 'Charles Dickens', 'Jane Austen', 'Mark Twain']],
        ['Which gas do plants absorb from the air?', ['Carbon dioxide', 'Oxygen', 'Nitrogen', 'Helium']],
        ['What is the currency of Japan?', ['Yen', 'Won', 'Yuan', 'Ringgit']],
        ['What is the capital of Canada?', ['Ottawa', 'Toronto', 'Vancouver', 'Montreal']],
        ['In which year did World War II end?', ['1945', '1939', '1950', '1918']],
    ],
    hard: [
        ['What is the smallest country in the world by area?', ['Vatican City', 'Monaco', 'San Marino', 'Liechtenstein']],
        ['Which scientist developed the theory of general relativity?', ['Albert Einstein', 'Isaac Newton', 'Niels Bohr', 'Max Planck']],
        ['What is the longest river in Africa?', ['The Nile', 'The Congo', 'The Niger', 'The Zambezi']],
        ['In which year did the Berlin Wall fall?', ['1989', '1991', '1987', '1985']],
        ['Which organ produces insulin?', ['Pancreas', 'Liver', 'Kidney', 'Spleen']],
        ['Which is the largest desert on Earth by area?', ['The Antarctic Desert', 'The Sahara', 'The Arabian Desert', 'The Gobi']],
        ['Who wrote the novel "1984"?', ['George Orwell', 'Aldous Huxley', 'Ray Bradbury', 'H.G. Wells']],
        ['Roughly how fast does light travel?', ['300,000 km per second', '150,000 km per second', '30,000 km per second', '3,000,000 km per second']],
        ['What is the capital of Turkey?', ['Ankara', 'Istanbul', 'Izmir', 'Antalya']],
        ['How many bones are in an adult human body?', ['206', '212', '198', '256']],
        ['Which empire was founded by Genghis Khan?', ['The Mongol Empire', 'The Ottoman Empire', 'The Persian Empire', 'The Roman Empire']],
        ['Which gas makes up most of Earth\'s atmosphere?', ['Nitrogen', 'Oxygen', 'Argon', 'Carbon dioxide']],
        ['What is the longest bone in the human body?', ['Femur', 'Tibia', 'Humerus', 'Fibula']],
        ['Which element has the chemical symbol "Pb"?', ['Lead', 'Platinum', 'Palladium', 'Phosphorus']],
    ],
    extreme: [
        ['What is the capital of Kazakhstan?', ['Astana', 'Almaty', 'Tashkent', 'Bishkek']],
        ['Which element has the chemical symbol "W"?', ['Tungsten', 'Tantalum', 'Titanium', 'Thallium']],
        ['Who wrote "The Brothers Karamazov"?', ['Fyodor Dostoevsky', 'Leo Tolstoy', 'Anton Chekhov', 'Ivan Turgenev']],
        ['Which is the only mammal capable of true, sustained flight?', ['The bat', 'The flying squirrel', 'The sugar glider', 'The colugo']],
        ['Who was the first woman to win a Nobel Prize?', ['Marie Curie', 'Dorothy Hodgkin', 'Mother Teresa', 'Bertha von Suttner']],
        ['What is the smallest bone in the human body?', ['The stapes', 'The incus', 'The malleus', 'The hyoid']],
        ['Which planet has a day that is longer than its year?', ['Venus', 'Mercury', 'Mars', 'Neptune']],
        ['Which Roman emperor legalised Christianity with the Edict of Milan in 313 AD?', ['Constantine', 'Nero', 'Diocletian', 'Augustus']],
        ['What is the capital of Burkina Faso?', ['Ouagadougou', 'Bamako', 'Niamey', 'Accra']],
        ['Who became the first Emperor of a unified China?', ['Qin Shi Huang', 'Liu Bang', 'Kublai Khan', 'Sun Yat-sen']],
        ['In which year did the Titanic sink?', ['1912', '1905', '1914', '1921']],
        ['How many keys does a standard modern piano have?', ['88', '76', '92', '100']],
    ],
    demon: [
        ['Which mathematician proved Fermat\'s Last Theorem in the 1990s?', ['Andrew Wiles', 'Grigori Perelman', 'Terence Tao', 'John Nash']],
        ['What is the atomic number of gold?', ['79', '47', '82', '74']],
        ['In which year did Constantinople fall to the Ottomans?', ['1453', '1492', '1389', '1517']],
        ['Which composer wrote the "Goldberg Variations"?', ['Johann Sebastian Bach', 'George Frideric Handel', 'Antonio Vivaldi', 'Joseph Haydn']],
        ['Roughly what is the Chandrasekhar limit?', ['1.4 solar masses', '3 solar masses', '0.5 solar masses', '10 solar masses']],
        ['What is the SI unit of magnetic flux density?', ['Tesla', 'Weber', 'Gauss', 'Henry']],
        ['In "P vs NP", what does the P stand for?', ['Polynomial', 'Probabilistic', 'Parallel', 'Prime']],
        ['What is the capital of Bhutan?', ['Thimphu', 'Paro', 'Punakha', 'Kathmandu']],
        ['Who wrote the "Critique of Pure Reason"?', ['Immanuel Kant', 'Georg Hegel', 'Friedrich Nietzsche', 'Arthur Schopenhauer']],
        ['What is the deepest known point in Earth\'s oceans?', ['Challenger Deep', 'The Tonga Trench', 'The Java Trench', 'The Puerto Rico Trench']],
        ['Which of these is the rarest common blood type?', ['AB negative', 'O negative', 'B negative', 'A negative']],
        ['Which 1648 treaty ended the Thirty Years\' War?', ['Peace of Westphalia', 'Treaty of Utrecht', 'Treaty of Vienna', 'Treaty of Versailles']],
        ['Who discovered the electron in 1897?', ['J.J. Thomson', 'Ernest Rutherford', 'James Chadwick', 'Niels Bohr']],
    ],
};

/** Picks a difficulty (weighted, unless one is given) and a random question from it. */
export function pickQuestion(difficulty = null) {
    let key = difficulty && QUESTIONS[difficulty] ? difficulty : null;
    if (!key) {
        const total = Object.values(DIFFICULTIES).reduce((sum, d) => sum + d.weight, 0);
        let roll = Math.random() * total;
        key = Object.keys(DIFFICULTIES).find((k) => (roll -= DIFFICULTIES[k].weight) < 0) ?? 'easy';
    }
    const list = QUESTIONS[key];
    const [question, answers] = list[Math.floor(Math.random() * list.length)];
    const options = answers.map((text, i) => ({ text, correct: i === 0 }));
    for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j], options[i]];
    }
    return { key, ...DIFFICULTIES[key], question, options };
}
