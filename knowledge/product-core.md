# Product core

> **Human-owned (S-GEN-018).** Written from the operator's vision statement of 2026-11-21. The journeys, glossary and priorities are the operator's words; invariants and details are confirmed later through the Analyst's kickoff questions and the ready gates.

## Vision
Replace today's manual routine, a nutrient spreadsheet plus a Claude chat that does the arithmetic and looks up missing labels, with one personal app on the phone that the Owner mostly talks to: a conversation logs what was eaten, plans the day, answers questions about it and adds products, and the screens stay for checking and fixing. The assistant remembers what the Owner told it in earlier conversations. Each day is planned, then logged, then compared against target ranges; each Saturday the week's shopping is planned by shop and the body is measured. Adding a product or saving a repeat dish should typically take under 5 minutes: a typical time, not a hard limit (INT-001#T317/T318, Q-012, Q-015).

There are no forbidden products. Any product may be eaten; the only rule is that each day's totals fit inside the daily target ranges.

## Today (what the app replaces)
- A spreadsheet of product labels: calories, fat, protein and other nutrients, plus the shop each product is bought in.
- When a product is not in the spreadsheet, Claude looks its nutrient values up online.
- Claude does the daily planning and comparison by hand in chat.

## Users and roles
- **Owner**: the single user. No sign-up, no sharing, no other roles.

## Core journeys
1. **Plan the day.** Plan what to eat at each of five meals, breakfast, brunch, lunch, afternoon snack and dinner, for today or the next day. For tomorrow, the app can ask Claude for a suggested plan, which the Owner then adjusts (REQ-022, REQ-024).
2. **Log and compare.** During the day, log what was actually eaten, and see how the day's totals compare with the daily target ranges.
3. **Keep the catalog.** Add products, with nutrients and shop, from a photo of the label, or by looking the values up when there is no label. Save repeat dishes, built from products, so they can be planned and logged in one step.
4. **Plan the week's shopping.** Every Saturday morning, plan the products to buy for the coming week, grouped by shop. The plan starts from a list suggested from what was eaten in the last 4 weeks (R-016).
5. **Measure.** Every Saturday, record body measurements and see the trend over the weeks.
6. **Talk to the app.** Do journeys 1 to 3 by conversation: describe a meal and its amounts to log it, ask for a plan for today or tomorrow and adjust it by talking, ask how the day stands, and name a new product or send a photo of its label to have it added. The assistant saves at once and says what it saved. "Undo that" takes back what today's conversation saved, newest first (REQ-027), and entries can be fixed on the screens until their day is closed. Each day has its own conversation, readable for 30 days (REQ-033). The assistant keeps what it learned about the Owner as memories the Owner can see, edit and delete.

## Glossary
- **Product**: a food with its nutrient values (calories, fat, protein and others) and the shop it is bought in. Nutrient values are per 100 g, as labels print them (Diet-Companion/diet-companion#37 comment 7126210508).
- **Label**: the nutrient panel on a product's package; the source of a product's values.
- **Dish**: a saved, reusable combination of products with amounts, prepared repeatedly.
- **Meal**: one of the five daily slots: breakfast, brunch, lunch, afternoon snack, dinner.
- **Day plan**: the products planned per meal for one day, with their amounts.
- **Log entry**: a product actually eaten at a meal, with its amount. Picking a dish, in the plan or the log, adds one ordinary entry per product in it (R-007); entries saved before that rule may still hold a whole dish (REQ-013).
- **Daily targets**: ranges (minimum to maximum, both inclusive) for calories, protein and fat. A day is on target when each total falls inside its range (R-011, R-012).
- **Day total**: the sum of a day's log entries for one nutrient, rounded to a whole number; the day plan has its own totals, compared the same way (R-012).
- **Closed day**: a day the Owner has confirmed as finished, which may be before the day ends. A closed day is past and never changes. The log of a day that isn't closed can still be edited. Only today, while it isn't closed, and the next day can be planned, whether or not earlier days are closed (R-013).
- **Weekly shopping plan**: the products to buy for one week, Saturday to Friday, grouped by shop. Only one exists at a time: starting a new one removes the last (R-027, R-029).
- **Measurement**: a dated set of body measurements, taken weekly.
- **Assistant**: the part of the app the Owner talks to; it acts on the journal, the plan and the catalog through the same rules as the screens.
- **Planning notes**: one page of free text the Owner writes about their routine and limits; it goes with every request for a suggested plan (REQ-023).
- **Memory**: a short fact the assistant learned from the Owner in a conversation and keeps for later ones; separate from the planning notes, which the Owner writes.

## Not in scope (for now)
- Catalog: nothing excluded (INT-001#T321/T322).
- Planning: more than one day ahead (REQ-013), or a whole week of meals (REQ-022).
- Journal: reopening a closed day (REQ-011); comparing plan and log per meal or per product (REQ-015).
- Assistant: body measurements, the weekly shopping plan and the target ranges by conversation; voice input beyond the phone keyboard's dictation (REQ-025).
- Targets: ranges for nutrients other than calories, protein and fat; a salt range may come later (INT-002#T59/T60).

## Constraints
- **Running cost**: hosting and the database stay under $50 per month (Diet-Companion/diet-companion#37 comment 7126210508; raised from $25 on 2026-12-11).
- **Model spend**: all the app's model calls (label recognition, lookup, suggestions and the assistant) share the Owner's Anthropic API allowance of $100 per month; the app warns at $80 and stops model calls at $95 until the next month, while the screens keep working (R-034; INT-005#T24, INT-005#T26, INT-005#T28).

## Invariants
_None confirmed yet._

## Fragile areas
_None known yet._
