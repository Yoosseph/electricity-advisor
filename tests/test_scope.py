"""Basic tests of the scope gate (evidence/scope.py). Standard library only, so CI runs them without installing anything:
    python -m unittest discover -s tests -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "evidence"))
import scope  # noqa: E402


class ScopeGate(unittest.TestCase):
    def test_se3_place_is_answered(self):
        self.assertEqual(scope.check_scope("Cheapest hours in Uppsala tonight?")["status"], "ok")

    def test_no_place_assumes_se3(self):
        self.assertEqual(scope.check_scope("When is electricity cheapest tonight?")["status"], "ok")

    def test_other_covered_zone_is_answered_for_it(self):
        result = scope.check_scope("What will the price be in Malmö tomorrow?")
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["zones"], ["SE4"])

    def test_place_split_between_covered_zones_asks(self):
        self.assertEqual(scope.check_scope("Cheapest hour in Gävle tomorrow?")["status"], "clarify")

    def test_split_place_with_zone_named_is_answered(self):
        self.assertEqual(scope.check_scope("Cheapest hour in Gävle SE3 tomorrow?")["zones"], ["SE3"])

    def test_other_country_abstains(self):
        result = scope.check_scope("What is the price in Norway?")
        self.assertEqual(result["status"], "abstain")
        self.assertEqual(result["reply"], scope.ABSTAIN)

    def test_unknown_place_asks(self):
        self.assertEqual(scope.check_scope("Price in Narnia tomorrow?")["status"], "clarify")

    def test_misspelled_place_is_answered(self):
        self.assertEqual(scope.check_scope("I live in Yönköping.")["zones"], ["SE3"])

    def test_town_that_is_not_a_municipality_is_answered(self):
        self.assertEqual(scope.check_scope("I live in Huskvarna")["zones"], ["SE3"])

    def test_town_that_is_a_word_is_not_a_place(self):
        self.assertEqual(scope.check_scope("Vad kostar elen ikväll?")["zones"], [])

    def test_zone_config_is_se3(self):
        self.assertEqual(scope.ZONES["zone"], "SE3")


if __name__ == "__main__":
    unittest.main()
