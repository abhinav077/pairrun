Rails.application.routes.draw do
  # Rails' own health page: 200 once the app has started. It doesn't touch the database.
  get "up" => "rails/health#show", as: :rails_health_check

  root "events#index"
  resources :events, only: :show

  resource :session, only: [ :new, :create ]
  get "my/events" => "my_events#index", as: :my_events
  post "my/events" => "my_events#create"
end
