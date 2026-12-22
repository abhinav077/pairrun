class MyEventsController < ApplicationController
  before_action :require_login

  def index
    @events = current_user.events.order(:id)
  end
end
