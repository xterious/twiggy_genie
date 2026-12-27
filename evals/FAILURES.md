# What failed and what we changed

Real failures only, newest first. Each entry says what the eval showed, the cause, and the change.

The failures below came from `gpt-4.1-mini` on 27 Dec 2026, which reached 46 of 48. With the same fixes in place, `gpt-6-luna` then passed 48 of 48 in three runs. A weaker model was useful here, because it showed where Genie depended on the model being careful.

## Found with a live model

**Genie gave up after guessing a cuisine.** For "jain food, gluten free", the model sometimes searched for `cuisine: "North Indian"` or `"Healthy"`, which the user never said. Nothing matched, so it told the user there was no Jain food, although 8 to 12 restaurants in each city had some. First we changed the tool description and the hint after an empty search. That was not enough: 3 of 48 tasks still failed in the next run. Then we moved it into code. If a search finds nothing and the user never mentioned that cuisine, Genie's search runs again without it. Limits the user stated are now also added to every search by code. The next run passed 47 of 48.
*Lesson: wording changes how often a model makes a mistake. Code decides whether the mistake matters.*

**"Dinner without dairy" found nothing.** Search read "dairy" as the name of a dish. Two dataset intents failed (21 and 28), although 14 to 16 restaurants had a match. Search now understands "without dairy", "no peanuts" and "gluten free" as limits.

**A plain agent got stuck asking the user to choose.** With only our MCP server, an outside agent listed five dishes, then kept asking "please specify the exact dish" when the user answered "yes, go ahead". It completed 12 of 15 tasks. Search now returns a `best_match`, and the server instructions say to pick one because the user decides at the preview. It then completed 15 of 15, twice in a row.

**"Swap the paneer for something less spicy" returned the same dish in another size.** It failed 3 of 3 times once we made the check strict enough to notice. A clearer prompt did not help. `get_menu` now has `less_spicy_than`, which returns only safe, milder, different dishes, closest first. It then passed 3 of 3.

**"Something nice" was ordered instead of asked about.** The prompt said to ask when there is "nothing to search for", and the model decided that "nice" was enough. The prompt now lists what makes a request clear: a dish, cuisine, restaurant, kind of food, or a meal with a limit.

**"Haan do kar do" confused the model after code had correctly refused it as a yes.** Genie told the user to say yes instead of making it two. The prompt now says that any message reaching the model after a preview is not an approval, and that "do" also means two.

## Found by using the live app

All 48 evals passed, and ordering by hand on the live site still found problems. Our tasks did not cover them.

**Genie quoted a biryani at ₹184 and then previewed it at ₹231.** Tadka Point 84 lists two dishes named "Mutton Biryani (Regular)". Genie offered one, searched again and picked the other. The preview showed the true total before the yes, but a quoted price should hold. `quotedDish` in `server/src/genie.ts` now keeps the dish at the price Genie quoted.

**"Non-veg" was read as "veg".** Search saw the word "veg" and looked for the opposite. It now reads "non-veg" as a whole.

**"हाँ" was not accepted as a yes.** The word pattern dropped Hindi vowel signs. It failed safely, because nothing was ordered, but the user could not confirm by typing Hindi. "हाँ दो" (yes, two) is still not a yes.

**A dish and a restaurant in one query found nothing.** "Mutton biryani from Tadka Point 84" now searches that restaurant.

Tests for all four are in `tests/`.

## Found before the live run

**"Haan do kar do" would have placed the wrong order.** The first yes check looked for approved words. "Do" was on the list because "kar do" means "do it", but "do" also means "two". Four of 16 test phrases were wrongly taken as a yes. The check now matches whole phrases, and anything left over means it is not a yes. Tests: `tests/unit.test.ts`; live scenario `m3`.

**"A dessert under ₹150" had no answer in Hyderabad.** No safe dish in the city costs that little, so the server returned an empty list of alternatives and an agent had nothing to say. Search now names the cheapest safe dish so the user can decide whether to raise the limit.
