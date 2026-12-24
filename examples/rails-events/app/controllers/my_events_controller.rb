class MyEventsController < ApplicationController
  before_action :require_login

  def index
    @events = current_user.events.order(:id)
  end

  def create
    current_user.events.create!(name: params.expect(:name), venue_id: 1)
    redirect_to my_events_path
  end
end
