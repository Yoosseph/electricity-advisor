# Smart Electricity Price Advisor – Component Summary

## 1. External Data Sources

- **elprisetjustnu.se:** Provides confirmed electricity prices for Sweden's four electricity zones (SE1–SE4).
- **ENTSO-E Transparency:** Provides electricity prices, demand forecasts and wind power forecasts that help our model predict future prices.
- **SMHI / Open-Meteo:** Provides weather information such as temperature and wind, which can affect electricity prices.

## 2. Daily Training & Release Pipeline (GitHub Actions)

- **Fetch:** Automatically downloads new electricity prices, weather information and energy forecasts from external APIs.
- **Validate:** Checks that the downloaded data is complete and correct before storing or using it.
- **Retrain Candidate:** Trains a new version of our machine learning model using updated historical data.
- **Gate:** Compares the new model against the current model and simple baselines, rejecting it if it does not meet our performance requirements.
- **Release:** Publishes the new model if it passes the evaluation, making it available to the application.
- **Baselines:** Simple prediction methods using prices from yesterday or last week, which we compare against our model.

## 3. Data Storage

- **Validated Daily Price Data:** Stores confirmed electricity prices that have passed validation so the assistant can retrieve them.
- **Historical Price & Feature Store:** Stores historical prices, weather and energy information used for training and forecasting.

## 4. Forecasting Service

- **Feature Builder:** Prepares information such as previous prices, weather and electricity demand into inputs for our model.
- **Model:** Predicts future electricity prices using machine learning, potentially with LightGBM, XGBoost or another algorithm.
- **Model Registry + Manifest:** Stores approved model versions along with their training information and evaluation results.

## 5. MCP Tool Layer

- **get_prices(zone, date):** Retrieves confirmed electricity prices for a selected zone and date.
- **forecast_prices(zone, horizon):** Uses our forecasting model to predict electricity prices for future periods.
- **cheapest_window(zone, duration, deadline, power_kw):** Finds the cheapest time to use electricity based on the user's requirements.
- **plan_cost(plan):** Calculates how much a particular electricity usage plan would cost.
- **compare_plans(a, b):** Compares two electricity usage plans to determine which is cheaper and how much money could be saved.

## 6. Assistant Application

- **LLM Orchestrator:** Understands the user's questions and decides which MCP tools to call to answer them.
- **Response Checker:** Verifies that the assistant's response matches the actual results returned by the tools.
- **Output Labels:** Indicates whether the electricity prices are confirmed or predicted, and shows uncertainty when relevant.

## 7. Web / Chat UI

- **Web / Chat UI:** Provides an interface where users can ask questions about electricity prices and receive recommendations.
- **User Questions:** Examples of questions include when to charge an electric car, how much money can be saved and whether electricity will be cheap this weekend.

## 8. User

- **Swedish Household:** The target user is someone who wants to reduce their electricity costs by choosing cheaper times to use electricity.
