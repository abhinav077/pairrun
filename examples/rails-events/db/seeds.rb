# The same data every time: 40 venues, 200 events with 10 talks each, and one demo user.
ActiveRecord::Base.transaction do
  ActiveRecord::Base.connection.truncate_tables("talks", "events", "venues", "users")

  # The demo login the flows use (login.setup.ts). It opens only this example's own data.
  demo = User.create!(id: 1, email: "demo@example.com", password: "events-demo-password")
  Venue.insert_all!((1..40).map { |n| { id: n, name: "Venue #{n}" } })
  Event.insert_all!((1..200).map do |n|
    { id: n, name: "Event #{n}", venue_id: n % 40 + 1, user_id: n <= 5 ? demo.id : nil }
  end)
  Talk.insert_all!((1..200).flat_map do |event|
    (1..10).map { |n| { event_id: event, title: "Talk #{n} of event #{event}" } }
  end)
end
